import { PUSH_TTL as TTL, PushOutcome, PushPermit, type AuthorizePushQuiet, type OnQuietOutcome } from "./push-quiet.js";
import type { IncomingMessage, Server } from "node:http";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { LiveTaskProjection, PushChannelCreateRequest, PushChannelUpdateRequest } from "@kulo/protocol";
import { ApnsPushRuntime, type ApnsRuntimeOptions, type NativeDispatchSummary, type PushAlertInput } from "./apns-runtime.js";
import { ApnsRelayStore, type ApnsRelayStoreOptions } from "./apns-store.js";
import { CloudP2pCoordinator, type CloudP2pCoordinatorOptions } from "./cloud-p2p-coordinator.js";
import { privateConnectionChat } from "./connection-access.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { assertDesktopOrHostOwner, handleApnsRoutes } from "./http/push-routes.js";
import { handleCloudP2pRoutes } from "./http/push-routes.js";
import { handlePushChannelRoutes, type PushChannelRouteContext } from "./http/push-routes.js";
import { PushChannelsRuntime, type PushChannelAlert } from "./push-channels-runtime.js";
import { PushChannelStoreError, PushChannelsStore, type PushChannelsStoreOptions } from "./push-channels-runtime.js";
import { createPushOutboundRequester, validatePushOutboundTarget, type PushOutboundGuardOptions } from "./push-outbound-guard.js";
import { bindPushPrivacy, LIVE_TASK_MIN_MS, liveTaskPrivacy, PushPrivacyTracker } from "./push-privacy.js";
import { bindTelegramStatus } from "./push-telegram-status.js";
import { bindTicketPushAuthorization, type BindTicketPush } from "./push-ticket-authorization.js";
import { RecentDedupeCache } from "./push-vault-store.js";
import { KuloStateDoc } from "./state.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";

type Listener = number | Pick<Server, "address"> | (() => number | undefined) | undefined;
type TargetEdit = Extract<PushChannelUpdateRequest, { type: string }>;

export interface PushConfigUpdate { updatedAt: number; pushRelayEnabled: boolean; directReady: boolean }
export interface PushCoordinatorOptions {
  apnsRuntime: ApnsPushRuntime; channelsRuntime: PushChannelsRuntime; privacyTracker: PushPrivacyTracker;
  hubId?: string; bindTicketPush?: BindTicketPush;
  authorizeQuiet?: AuthorizePushQuiet; onQuietOutcome?: OnQuietOutcome; redact?: (text: string) => string;
  onLiveTaskChange?(): void;
  subscribe: NonNullable<ApnsRuntimeOptions["subscribe"]>; isHandoverBarrierActive(): boolean;
  broadcastPushConfigUpdated(update: PushConfigUpdate): void; now?: () => number; fallbackSoftTimeoutMs?: number;
}
interface PushWiringOptions extends Pick<ApnsRuntimeOptions,
  "stateDir" | "hubId" | "devices" | "getCurrentTicketBoard" | "listTopics" | "getSettings" | "isHandoverBarrierActive"> {
  devices: ApnsRuntimeOptions["devices"] & { readonly localNodeId?: string; readonly legacyLocalNodeId?: string };
  harness: Pick<Harness, "commit">;
  authorizeQuiet: AuthorizePushQuiet; onQuietOutcome?: OnQuietOutcome;
  liveTaskDelivery: LiveTaskDelivery;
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
      onUrgentPush: e => apns.handleNotification(e, alert => pub({
        ...alert, subtitle: undefined, nativeOnly: !!alert.privateContext,
      })),
      onTicketDelta: (d) => {
        for (const t of d.upsert) priv.observeTicket(t);
        apns.handleTicketDelta(d, pub, options.bindTicketPush);
        for (const { id } of d.upsert) if (!priv.isTicketPrivate(id) && apns.hasPrivateTicketProvenance(id)) priv.markTicketPrivate(id);
        // APNs handles failure and attention only. A committed task result can
        // notify Telegram without adding a second native or personal Bot push.
        for (const t of d.upsert) {
          if (!options.bindTicketPush || t.status !== "ready" || t.resultDelivery !== "submitted" || !t.completedAt ||
              apns.isAnyMobileForeground() || !options.channelsRuntime.store.listViews().some(c => c.type === "telegram" && c.enabled)) continue;
          const authorize = options.bindTicketPush(t);
          void this.#telegramCompletion({
            eventId: "completed." + t.id + "." + t.completedAt, category: "reply_completed", createdAt: t.completedAt,
            title: "任务完成", summary: t.title, privateContext: apns.isTicketPrivate(t.id),
            destination: { kind: "task", ticketId: t.id, hubId: options.hubId ?? "local" },
            authorize: async () => await authorize() && !apns.isAnyMobileForeground(),
          }).catch(logErr);
        }
        options.onLiveTaskChange?.();
      },
      onTopics: (topics) => {
        const named = topics.filter((t) => t.id !== "root");
        priv.observeTopics(named); apns.handleTopics(topics, pub);
        for (const { id } of named) if (!priv.isTopicPrivate(id) && apns.isTopicPrivate(id)) priv.markTopicPrivate(id);
      },
      onTopicView: (id, msgs, live) => {
        if (id !== "root") priv.observeTopicView(id, msgs, live);
        else priv.observeRootTurn(msgs, live);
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

  async #channels(a: PushChannelAlert, opts: Parameters<PushChannelsRuntime["dispatchAlert"]>[1], report: PushOutcome) {
    const results = await this.#opts.channelsRuntime.dispatchAlert(a, opts);
    for (const r of results ?? []) {
      if (r.ok) report.record("accepted");
      else if (r.code !== "outbound_blocked") report.record(r.code === "timeout" || r.code === "transport_error" ? "unknown" : "failed");
    }
  }

  #duplicate(a: PushChannelAlert, now: number) {
    this.#recent.pruneExpired(now);
    // A topic may be muted where the alert for the same situation is allowed.
    // Each device and channel still deduplicates deliveries across categories.
    const key = a.dedupeKey?.startsWith("situation:") ? `${a.category}\0${a.dedupeKey}` : a.dedupeKey;
    const keys = key ? [a.eventId, key] : [a.eventId];
    const dup = this.#recent.hasAny(keys, now);
    this.#recent.record(keys, now, true);
    return dup;
  }

  async #review(permit: PushPermit) {
    // A decision can take longer than a recipient edit. Never reroute a
    // single-use delivery to a device or destination added in the meantime.
    const { apnsRuntime, channelsRuntime } = this.#opts;
    const targets = new Map<string, number>();
    for (const c of channelsRuntime.store.listViews()) {
      if (c.enabled && c.ready && c.updatedAt !== undefined) targets.set((c.type === "telegram" ? "telegram:" : "channel:") + c.id, c.updatedAt);
    }
    for (const d of apnsRuntime.store.listDevices()) {
      if (apnsRuntime.getDeviceRouteLabel(d.deviceId) === "pushRelay") targets.set("apns:" + d.deviceId, d.updatedAt);
    }
    if (!await permit.check()) return false;
    if (permit.singleUse) permit.lease.targets = targets;
    return true;
  }

  async #telegramCompletion(a: PushChannelAlert) {
    if (this.#opts.authorizeQuiet && a.authorize && !await a.authorize()) return;
    if (this.#closed || this.#opts.isHandoverBarrierActive() || this.#duplicate(a, this.#now())) return;
    const permit = new PushPermit(a, "push", this.#now, this.#opts.authorizeQuiet, this.#opts.redact);
    if (this.#opts.authorizeQuiet && !await this.#review(permit)) return;
    const report = new PushOutcome(permit, this.#opts.onQuietOutcome);
    await this.#channels({ ...a, quietLease: permit.lease }, { telegramOnly: true, triggerModes: ["always_offline", "fallback_when_no_apns"] }, report);
    await report.finish();
  }

  async dispatchAlert(a: PushAlertInput): Promise<NativeDispatchSummary> {
    if (a.authorize && !await a.authorize()) return suppressed("superseded");
    if (this.#closed || this.#opts.isHandoverBarrierActive()) return suppressed("handover");
    const now = this.#now();
    if (now - a.createdAt > TTL) return suppressed("expired");
    if (this.#duplicate(a, now)) return suppressed("duplicate");
    const { apnsRuntime: apns, channelsRuntime: ch } = this.#opts, fg = apns.isAnyMobileForeground();
    if (fg && !a.breakthrough) return suppressed("foreground");
    const privacy = this.#capturePrivacy(a);
    const permit = new PushPermit(privacy, "push", this.#now, this.#opts.authorizeQuiet, this.#opts.redact);
    if (this.#opts.authorizeQuiet && !await this.#review(permit)) return suppressed("quiet");
    if (!this.#active(a)) return suppressed("handover");
    if (this.#opts.authorizeQuiet && a.authorize && !await a.authorize()) return suppressed("superseded");
    if (permit.singleUse && !apns.isUnread(a)) return suppressed("read");
    const report = new PushOutcome(permit, this.#opts.onQuietOutcome);
    a = { ...a, quietLease: permit.lease };
    const chAlert = { ...privacy, quietLease: permit.lease };
    if (this.#opts.authorizeQuiet) chAlert.authorize = async () =>
      (!a.authorize || await a.authorize()) && this.#active(a) && !apns.isAnyMobileForeground()
        && (!permit.singleUse || apns.isUnread(a));
    const sendCh = async (m: "always_offline" | "fallback_when_no_apns") => {
      if (m === "fallback_when_no_apns" && this.#opts.authorizeQuiet) {
        if (!await permit.check() || !this.#active(a) || vetoed || apns.isAnyMobileForeground()) return;
      }
      return this.#channels(chAlert, { triggerModes: [m] }, report).catch(logErr);
    };
    const parallel = !fg && !a.test && !a.nativeOnly ? sendCh("always_offline") : undefined;
    let fallback: ReturnType<typeof sendCh> | undefined, settled = false, vetoed = false, timer: ReturnType<typeof setTimeout> | undefined;
    this.#pending.set(a.collapseId, a);
    const clearT = () => { if (timer !== undefined) { clearTimeout(timer); this.#timers.delete(timer); timer = undefined; } };
    const sendFb = (checkRead: boolean) => {
      if (fallback || vetoed || permit.consumed || a.test || a.nativeOnly || !this.#active(a) || this.#pending.get(a.collapseId) !== a || apns.isAnyMobileForeground()) return;
      if (checkRead && !apns.hasUnreadEligibleDevice(a)) return;
      fallback = sendCh("fallback_when_no_apns");
    };
    if (!a.test && !a.nativeOnly) void ch.ready.then(() => {
      if (settled || vetoed || !this.#active(a) || !ch.store.listViews().some((c) => c.enabled && c.triggerMode === "fallback_when_no_apns" && (c.categories === null || c.categories.includes(a.category)))) return;
      timer = setTimeout(() => { clearT(); sendFb(true); }, Math.max(0, now + (this.#opts.fallbackSoftTimeoutMs ?? 12_000) - this.#now()));
      timer.unref?.(); this.#timers.add(timer);
    }).catch(logErr);
    let summary: NativeDispatchSummary;
    try {
      summary = await apns.dispatchAlert(a, (r) => { if (r.deliveredCount || r.unknownCount || r.status === "suppressed") { vetoed = true; clearT(); } });
      if (summary.status === "no_ready_device") sendFb(false); else if (summary.status === "all_failed") sendFb(true);
    } finally { settled = true; clearT(); if (this.#pending.get(a.collapseId) === a) this.#pending.delete(a.collapseId); }
    if (summary.deliveredCount) report.record("accepted");
    else if (summary.unknownCount) report.record("unknown");
    else if (summary.failedCount) report.record("failed");
    await Promise.all([parallel, fallback]);
    await report.finish();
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
  const privacyTracker = new PushPrivacyTracker({ stateDir: o.stateDir, onPersist: () => {
    liveTasks.refresh();
    o.onPersist({ vaultChanged: false });
  } });
  const liveTasks = new LiveTaskPublisher(o, privacyTracker);
  const unbindPrivacy = bindPushPrivacy(o.harness, privacyTracker);
  const apnsRuntime = new ApnsPushRuntime({
    ...shared, authorizeQuiet: o.authorizeQuiet, relayStore: new ApnsRelayStore(shared), privacy: privacyTracker, hubId: o.hubId, devices: o.devices,
    getCurrentTicketBoard: o.getCurrentTicketBoard, listTopics: o.listTopics, getSettings: o.getSettings, isHandoverBarrierActive: o.isHandoverBarrierActive,
  });
  const guard = { getForbiddenSelfPorts: () => listenerPorts(o.getInternalListeners()) };
  const channelsRuntime = new PushChannelsRuntime({
    authorizeQuiet: o.authorizeQuiet,
    store: new GuardedPushChannelsStore({ ...shared, getDeviceId: () => o.devices.localNodeId ?? "local",
      getLegacyDeviceId: () => o.devices.legacyLocalNodeId }, guard), requester: createPushOutboundRequester(guard), privacy: privacyTracker,
    // System notifications still reach the owner. Independent members and
    // groups cannot inject arbitrary message text into an external chat.
    allowTelegramPreview: async dst => {
      if (!dst || dst.hubId !== o.hubId) return false;
      return o.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const task = dst.kind === "task" ? st.tickets[dst.ticketId] : undefined;
        const id = dst.kind === "topic" ? dst.topicId : task?.originTopicId;
        const topic = id && st.topics?.[id];
        if (!topic || (task && task.originConversationId !== topic.conversationId)) return false;
        if (task?.memberExecution && task.memberExecution.memberId !== "kulo" && task.memberExecution.memberId !== "orchestrator") return false;
        return privateConnectionChat(st, topic.conversationId);
      }, BACKGROUND_CONTEXT);
    },
    getGlobalContentPreview: () => apnsRuntime.store.getContentPreview(), getHubName: o.getHubName,
    redact: (t) => o.connectionManager.redact(t), isHandoverBarrierActive: o.isHandoverBarrierActive,
  });
  const unbindTelegram = bindTelegramStatus(o.harness, () => channelsRuntime.store.listViews().filter(c => c.type === "telegram"));
  const coordinator = new PushCoordinator({
    authorizeQuiet: o.authorizeQuiet, onQuietOutcome: o.onQuietOutcome, redact: text => o.connectionManager.redact(text),
    hubId: o.hubId, apnsRuntime, channelsRuntime, privacyTracker, subscribe: o.subscribe, onLiveTaskChange: liveTasks.refresh,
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
    apnsRuntime, channelsRuntime, coordinator, privacyTracker, cloudP2p, liveTasks,
    async handlePushRoutes(ctx: PushChannelRouteContext) {
      return await handleApnsRoutes(ctx, apnsDeps) || await handleCloudP2pRoutes(ctx, p2pDeps) || handlePushChannelRoutes(ctx, chDeps);
    },
    async reloadFromDisk() {
      privacyTracker.reloadFromDisk();
      liveTasks.refresh();
      await Promise.all([apnsRuntime.reloadFromDisk(), channelsRuntime.reloadFromDisk(), cloudP2p.reloadFromDisk()]);
    },
    async onDeviceRemoved(id: string) {
      mobileTestRequests.delete(id);
      await Promise.all([apnsRuntime.onDeviceRemoved(id), cloudP2p.onDeviceRemoved(id)]);
    },
    close() {
      unbindTelegram(); unbindPrivacy(); liveTasks.close(); coordinator.close(); cloudP2p.close(); apnsRuntime.close(); channelsRuntime.close(); mobileTestRequests.clear();
    },
  };
}

export interface LiveTaskDelivery {
  principals(): Set<string>;
  issue(principal: string, id: string, runEpoch: number, privacy: PushPrivacyTracker): Promise<{ id: string; expiresAt: number } | undefined>;
  send(principal: string, task: LiveTaskProjection): void;
}
type LiveTaskOptions = Pick<PushWiringOptions, "hubId" | "harness" | "liveTaskDelivery" | "getCurrentTicketBoard" | "isHandoverBarrierActive">;
type LiveState = Pick<LiveTaskProjection, "taskRef" | "runEpoch" | "phase" | "privacy">;

// Deltas and reconnects are invalidation hints only. A quiet task still crosses
// the long-running threshold and renews its lease without producing more deltas.
export class LiveTaskPublisher {
  #published = new Map<string, LiveState>();
  #revision = 0;
  #timer?: NodeJS.Timeout;
  #closed = false;
  #dirty = false;
  #running = false;
  #queued = false;
  constructor(private readonly opts: LiveTaskOptions, private readonly privacy: PushPrivacyTracker) {}

  refresh = () => {
    if (this.#closed) return;
    this.#dirty = true;
    if (this.#running || this.#queued) return;
    this.#queued = true;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#flush(), 20).unref();
  };

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#published.clear();
  }

  async #flush() {
    this.#queued = false;
    this.#running = true;
    this.#dirty = false;
    const { harness, hubId, liveTaskDelivery: delivery, isHandoverBarrierActive, getCurrentTicketBoard } = this.opts;
    let renewAt = Infinity;
    const stale = () => this.#dirty || this.#closed || isHandoverBarrierActive();
    try {
      const recipients = delivery.principals();
      if (!recipients.size || stale()) return;
      const now = Date.now();
      const ids = getCurrentTicketBoard().tickets.filter(t => {
        if (t.status !== "running") return this.#published.has(t.id);
        if (!t.startedRunningAt || t.schedule) return false;
        const eligibleAt = t.startedRunningAt + LIVE_TASK_MIN_MS;
        if (eligibleAt <= now) return true;
        renewAt = Math.min(renewAt, eligibleAt);
        return false;
      }).map(t => t.id);
      if (!ids.length) { this.#published.clear(); return; }

      const tasks = await harness.commit(async tx => {
        const state = await tx.doc(KuloStateDoc), rows: [string, LiveState][] = [];
        for (const id of ids) {
          const t = state.tickets[id], prev = this.#published.get(id);
          if (!t || t.id !== id || (t.status !== "running" && prev?.runEpoch !== t.runEpoch)) continue;
          const privacy = await liveTaskPrivacy(tx, t, this.privacy, now);
          if (!privacy) continue;
          const ext = t.externalExecution;
          const waiting = ext?.pendingPermissions?.some(p => ext.userPromptedPermissions?.includes(p.id));
          const phase = t.status === "running" ? (waiting ? "approval" : "running")
            : t.status === "waiting" || t.status === "blocked" ? "waiting"
            : t.status === "ready" ? "finished" : t.status === "failed" || t.status === "stopped" ? "failed" : undefined;
          if (!phase) continue;
          const taskRef = createHash("sha256").update(JSON.stringify([hubId, t.id, t.createdAt])).digest("hex").slice(0, 32);
          const restricted = privacy === "restricted" || prev?.privacy === "restricted" || !await isWorkerRelayOriginCurrent(tx, t);
          rows.push([id, { taskRef, runEpoch: t.runEpoch, phase, privacy: restricted ? "restricted" : "public_status" }]);
        }
        return rows;
      }, BACKGROUND_CONTEXT);

      const active = new Map<string, LiveState>();
      for (const [id, task] of tasks) {
        if (stale()) return;
        const terminal = task.phase === "finished" || task.phase === "failed";
        for (const principal of recipients) {
          let privacy = task.privacy;
          let ref: Awaited<ReturnType<LiveTaskDelivery["issue"]>>;
          if (task.phase === "approval" && privacy === "public_status") {
            try { ref = await delivery.issue(principal, id, task.runEpoch, this.privacy); }
            catch { privacy = "restricted"; logErr(); }
          }
          if (stale()) return;
          const at = Date.now();
          if (this.privacy.isTicketPrivate(id)) privacy = "restricted";
          const actionable = ref && privacy === "public_status" && ref.expiresAt > at ? ref : undefined;
          if (actionable) renewAt = Math.min(renewAt, actionable.expiresAt);
          this.#revision = Math.max(this.#revision + 1, at);
          delivery.send(principal, {
            ...task, privacy, revision: this.#revision, expiresAt: at + (terminal ? 8_000 : 90_000),
            ...(actionable && { approvalRef: actionable.id, expiresAt: actionable.expiresAt }),
          });
        }
        if (!terminal) active.set(id, task);
      }
      this.#published = active;
      if (active.size) renewAt = Math.min(renewAt, Date.now() + 40_000);
    } catch {
      // Never log the failed payload, source text or device-specific approval reference.
      logErr();
      renewAt = Date.now() + 40_000;
    } finally {
      this.#running = false;
      if (!this.#closed && this.#dirty) this.refresh();
      else if (!this.#closed && Number.isFinite(renewAt)) {
        this.#timer = setTimeout(this.refresh, Math.max(1, renewAt - Date.now())).unref();
      }
    }
  }
}
