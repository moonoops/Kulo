import type { TelegramChannelView } from "@kulo/protocol";

const sources = new WeakMap<object, () => TelegramChannelView[]>();

export function bindTelegramStatus(harness: object, list: () => TelegramChannelView[]) {
  sources.set(harness, list);
  return () => { if (sources.get(harness) === list) sources.delete(harness); };
}

/** A read-only projection. No delivery API or recipient identifier enters Agent context. */
export function getTelegramStatus(harness: object, privileged: boolean) {
  return (sources.get(harness)?.() ?? []).filter(c => privileged || c.allAgentsAvailable).map(c => ({
    id: c.id, serviceId: "telegram" as const, accountLabel: c.accountLabel, remark: c.remark, deviceId: c.deviceId,
    allAgentsAvailable: c.allAgentsAvailable, transport: "channel" as const,
    status: !c.enabled ? "paused" as const : c.ready && !c.lastErrorCode ? "connected" as const : "error" as const,
    capabilities: ["notify"] as ["notify"],
  }));
}
