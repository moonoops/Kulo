import type { IncomingMessage, Server } from "node:http";
import type { PushChannelCreateRequest, PushChannelUpdateRequest } from "@kulo/protocol";
import { ApnsRelayStore, type ApnsRelayStoreOptions } from "./apns-relay-store.js";
import { ApnsPushRuntime, type ApnsRuntimeOptions } from "./apns-runtime.js";
import { CloudP2pCoordinator, type CloudP2pCoordinatorOptions } from "./cloud-p2p-coordinator.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { assertDesktopOrHostOwner, handleApnsRoutes } from "./http/apns-routes.js";
import { handleCloudP2pRoutes } from "./http/cloud-p2p-routes.js";
import { handlePushChannelRoutes, type PushChannelRouteContext } from "./http/push-channels-routes.js";
import { PushChannelsRuntime } from "./push-channels-runtime.js";
import { PushChannelStoreError, PushChannelsStore, type PushChannelsStoreOptions } from "./push-channels-store.js";
import { PushCoordinator, type PushCoordinatorOptions } from "./push-coordinator.js";
import { createPushOutboundRequester, validatePushOutboundTarget, type PushOutboundGuardOptions } from "./push-outbound-guard.js";
import { PushPrivacyTracker } from "./push-privacy.js";

type Listener = number | Pick<Server, "address"> | (() => number | undefined) | undefined;
type TargetEdit = Extract<PushChannelUpdateRequest, { type: string }>;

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

function savedListenerPort(read: () => number | undefined): number | undefined {
  try { return read(); }
  catch (error) {
    if (error instanceof DeviceConnectionError && error.code === "connector_listener_state_invalid") return undefined;
    throw error;
  }
}

function listenerPorts(listeners: readonly Listener[]): Set<number> {
  const ports = new Set<number>();
  for (const entry of listeners) {
    const listener = typeof entry === "function" ? savedListenerPort(entry) : entry;
    if (typeof listener === "number") ports.add(listener);
    else {
      const address = listener?.address();
      if (address && typeof address === "object") ports.add(address.port);
    }
  }
  return ports;
}

function changedOutboundUrl(edit: TargetEdit, savedOrigin?: string): string | undefined {
  if (edit.type === "webhook") return edit.url;
  const origin = edit.serverOrigin ?? savedOrigin;
  if (edit.type === "bark") return origin && (edit.serverOrigin || edit.deviceKey) ? new URL("/push", origin).href : undefined;
  return edit.serverOrigin || edit.topic ? origin : undefined;
}

/** Check the adapter's actual URL before the store writes credentials or public metadata. */
class GuardedPushChannelsStore extends PushChannelsStore {
  constructor(options: PushChannelsStoreOptions, private readonly guard: PushOutboundGuardOptions) {
    super(options);
  }

  async #check(url: string | undefined): Promise<void> {
    if (url === undefined) return;
    const target = await validatePushOutboundTarget(url, this.guard);
    if (!target.ok) throw new PushChannelStoreError(400, target.code === "outbound_blocked" ? target.code : "invalid_target",
      "推送目标无法通过出站地址校验。");
  }

  override async createChannel(input: PushChannelCreateRequest) {
    await this.#check(changedOutboundUrl(input));
    return super.createChannel(input);
  }

  override async updateChannel(id: string, patch: PushChannelUpdateRequest) {
    if ("type" in patch) {
      await this.ready;
      const current = this.getView(id);
      if (current?.type === patch.type) await this.#check(changedOutboundUrl(patch, current.endpointSummary));
    }
    return super.updateChannel(id, patch);
  }
}

export function createPushWiring(options: PushWiringOptions) {
  const { stateDir, connectionManager, onPersist, isHandoverBarrierActive, subscribe, broadcastPushConfigUpdated } = options;
  const shared = { stateDir, connectionManager, onPersist };
  const privacyTracker = new PushPrivacyTracker({ stateDir, onPersist: () => onPersist({ vaultChanged: false }) });
  const relayStore = new ApnsRelayStore(shared);
  const apnsRuntime = new ApnsPushRuntime({
    ...shared, relayStore, privacy: privacyTracker, hubId: options.hubId, devices: options.devices,
    getCurrentTicketBoard: options.getCurrentTicketBoard, listTopics: options.listTopics, getSettings: options.getSettings,
    isHandoverBarrierActive,
  });
  const outboundGuard = { getForbiddenSelfPorts: () => listenerPorts(options.getInternalListeners()) };
  const channelsRuntime = new PushChannelsRuntime({
    store: new GuardedPushChannelsStore(shared, outboundGuard), requester: createPushOutboundRequester(outboundGuard),
    privacy: privacyTracker, getGlobalContentPreview: () => apnsRuntime.store.getContentPreview(),
    getHubName: options.getHubName, redact: text => connectionManager.redact(text), isHandoverBarrierActive,
  });
  const coordinator = new PushCoordinator({
    apnsRuntime, channelsRuntime, privacyTracker, subscribe, isHandoverBarrierActive, broadcastPushConfigUpdated,
  });
  const cloudP2p = new CloudP2pCoordinator({
    ...shared, hubId: options.hubId, mobileConnector: options.mobileConnector,
    ensureMobileConnector: options.ensureMobileConnector, getClusterEpoch: options.getClusterEpoch,
    getProxyUrl: () => apnsRuntime.store.getProxyUrl(), isHandoverBarrierActive,
    broadcastCloudP2pUpdated: options.broadcastCloudP2pUpdated,
  });
  const mobileTestRequests = new Map<string, number>();
  const apnsDeps = { runtime: apnsRuntime, requireMobileConnector: options.requireMobileConnector, mobileTestRequests,
    onConfigUpdated: () => coordinator.notifyPushConfigUpdated() };
  const cloudP2pDeps = { coordinator: cloudP2p, requireMobileConnector: options.requireMobileConnector };
  const channelDeps = { runtime: channelsRuntime, assertOwnerAccess: assertDesktopOrHostOwner,
    canManagePushCredentials: (ctx: PushChannelRouteContext) => ctx.authority.hasSecureOwnerTransport };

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
      coordinator.close();
      cloudP2p.close();
      apnsRuntime.close();
      channelsRuntime.close();
      mobileTestRequests.clear();
    },
  };
}
