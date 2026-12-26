import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { isLoopbackHost } from "./net-policy.js";
import type { VerifiedDeviceInput } from "./device-connection-record.js";

type Driver = "apple-health" | "home-assistant";
type Binding = VerifiedDeviceInput;
const queues = new WeakMap<object, SerialQueue>();
const fingerprint = (...data: string[]) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const hostId = (hub: HubRuntime) => hub._rt.clusterHostContext?.localNodeId ?? hub.envManager.localEnvId;
const same = (a: Binding, b: Binding) => a.driverId === b.driverId && a.profile === b.profile &&
  a.deviceId === b.deviceId && a.accountFingerprint === b.accountFingerprint;
const changed = () => new KuloHttpError(409, "connection_changed", "来源已变更，请刷新连接后重试。");

/** Project consented sources, never query health samples or copy data into the connection store. */
function healthBindings(hub: HubRuntime): Binding[] | undefined {
  const service = hub.appleHealth;
  if (service.isDegraded()) return;
  const config = service.getConfig(), ext = service.getExtConfig();
  const enabled = config.enabled && ext.sourceState === "receiving";
  const sources = service.store.listSourceIdentities();
  const bindings: Binding[] = [];
  for (const row of sources) {
    const { sourceDeviceId: source, sourceKind: kind } = row;
    const imported = kind === "mac_import";
    const deviceId = imported ? hostId(hub) : source;
    bindings.push({
      deviceId, driverId: "apple-health", profile: kind, accountFingerprint: fingerprint("apple-health", source, kind),
      deviceName: hub.envManager.getEnvDescriptor(deviceId)?.name ?? (imported ? "Hub" : kind === "watch" ? "Apple Watch" : kind === "ipados" ? "iPad" : "iPhone"),
      accountLabel: imported ? "本机导入" : "健康同步", deviceStatus: enabled ? undefined : "paused",
    });
  }
  // The owner may enable sync before the first phone is paired. This entry
  // authorizes no phone. A real source always gets its own ID and sharing flag.
  if (!bindings.length && enabled) bindings.push({
    deviceId: hostId(hub), driverId: "apple-health", profile: "pending", accountLabel: "等待设备同步",
    accountFingerprint: fingerprint("apple-health", "pending"), deviceStatus: "needs_auth",
  });
  return bindings;
}

async function homeBindings(hub: HubRuntime): Promise<Binding[]> {
  const ha = (await hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT))?.homeAssistant;
  if (!ha?.baseUrl) return [];
  const url = URL.parse(ha.baseUrl);
  if (!url || url.username || url.password || url.search || url.hash) return [];
  const live = await hub.homeAssistant.status();
  const current = (await hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT))?.homeAssistant;
  if (!current || ha.bindingId !== current.bindingId || ha.baseUrl !== current.baseUrl || ha.enabled !== current.enabled) throw changed();
  const host = hostId(hub), loopback = isLoopbackHost(url.hostname);
  const deviceId = loopback ? ha.boundNodeId ?? hub._rt.clusterHostContext?.legacyLocalNodeId ?? host : host;
  const paused = !ha.enabled || deviceId !== host;
  const needsAuth = !live.hasToken || /HTTP (?:401|403)\b/.test(live.error ?? "");
  return [{
    driverId: "home-assistant", deviceId, profile: "home-assistant", accountLabel: "智能家居",
    accountFingerprint: fingerprint("home-assistant", url.origin, url.pathname, ha.bindingId ?? "legacy"),
    deviceName: hub.envManager.getEnvDescriptor(deviceId)?.name,
    deviceStatus: paused ? "paused" : needsAuth ? "needs_auth" : !live.connected || live.stale ? "offline" : undefined,
  }];
}

/** The dedicated settings remain authoritative. Repeated startup and identical
 * ingests preserve the same connection id, revision, note and sharing choice. */
export function syncAssistantDeviceConnections(hub: HubRuntime, only?: Driver): Promise<void> {
  let queue = queues.get(hub);
  if (!queue) queues.set(hub, queue = new SerialQueue());
  return queue.run(async () => {
    const cm = hub.connectionManager;
    for (const driver of only ? [only] : ["apple-health", "home-assistant"]) {
      const wanted = driver === "apple-health" ? healthBindings(hub) : await homeBindings(hub);
      const existing = cm.listDeviceConnections().filter(c => c.driverId === driver);
      if (!wanted) {
        // A degraded data store is not proof that a source was removed.
        for (const c of existing) if (cm.getConnectionRecord(c.id)?.deviceStatus !== "paused") await cm.setDeviceStatus(c.id, c.revision, "paused");
        continue;
      }
      for (const c of existing) if (!wanted.some(row => same(c, row))) await hub._rt.connectionsBridge.removeConnection(c.id, c.revision);
      for (const input of wanted) {
        const prev = existing.find(c => same(c, input));
        if (!prev) await cm.registerDevice({ ...input, allAgentsAvailable: false });
        else if (cm.getConnectionRecord(prev.id)?.deviceStatus !== input.deviceStatus) await cm.setDeviceStatus(prev.id, prev.revision, input.deviceStatus);
      }
    }
  });
}

export async function readAssistantDeviceConnection(hub: HubRuntime, record: P.DeviceConnection, action: string,
  params: Record<string, unknown> = {}): Promise<P.ConnectionUseResult> {
  if (action !== "status" || Object.keys(params).length || !["apple-health", "home-assistant"].includes(record.driverId)) {
    throw new KuloHttpError(400, "connection_action_unsupported", "此连接只支持查询状态。");
  }
  const candidates = record.driverId === "apple-health" ? healthBindings(hub) : await homeBindings(hub);
  const binding = candidates?.find(c => same(record, c));
  const current = hub.connectionManager.listDeviceConnections().find(c => c.id === record.id);
  if (!binding || !current || current.revision !== record.revision || !same(record, current)) throw changed();
  const status = binding.deviceStatus ?? "connected";
  return { kind: "app", output: JSON.stringify({ status }) };
}

/** Include consent changes, including pause and resume, in the confirmation identity. */
export async function homeAssistantActionBinding(hub: HubRuntime) {
  if (hub.isHandoverBarrierActive || hub._rt.closed) return;
  const before = await hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
  const [target] = await homeBindings(hub);
  if (!target || target.deviceStatus) return;
  const epoch = before?.providerEpochs?.["home-assistant"] ?? 0;
  const after = await hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
  if (epoch !== (after?.providerEpochs?.["home-assistant"] ?? 0) || !after?.homeAssistant?.enabled) return;
  const c = hub.connectionManager.listDeviceConnections().find(r => same(r, target));
  if (!c || hub.isHandoverBarrierActive || hub._rt.closed) return;
  return { driverId: "home-assistant" as const, envId: c.deviceId, connectionId: c.id,
    connectionRevision: c.revision, sourceVersion: String(epoch) };
}

export async function disconnectAssistantDeviceConnection(_hub: HubRuntime, record: P.DeviceConnection): Promise<void> {
  // Health pauses all sources together. Deleting a health source would destroy
  // its history, a different user action with its own confirmation and consent.
  const name = record.driverId === "apple-health" ? "Apple 健康" : "Home Assistant";
  throw new KuloHttpError(409, "connection_dedicated_settings_required", "请在「" + name + "」的专属配置中停用连接。");
}
