import { Chip } from "@heroui/react";
import { isWatchOsPlatform, type DeviceClientKind, type DeviceSystemInfo, type EnvNodeDescriptor, type InterconnectedDevice } from "@kulo/protocol";
import { translate as tr, useI18n } from "../kulo-i18n";
import { KuloIcon } from "../kulo-icon";
import type { KuloIconName } from "../kulo-icons";

export function deviceDisplayKind(device: Pick<InterconnectedDevice, "deviceKind" | "info">): DeviceClientKind {
  const platform = device.info?.platform.trim().toLowerCase();
  if (platform === "watchos" || device.deviceKind === "watchos") return "watchos";
  if (device.deviceKind === "ios" || device.deviceKind === "android") return device.deviceKind;
  return platform === "ios" || platform === "android" ? platform : "computer";
}

export function watchDeviceIds(paired: readonly Pick<InterconnectedDevice, "id" | "deviceKind" | "info">[] | undefined, envs: readonly Pick<EnvNodeDescriptor, "id" | "platform">[]): Set<string> {
  const ids = new Set<string>();
  for (const d of paired ?? []) if (deviceDisplayKind(d) === "watchos") ids.add(d.id);
  for (const e of envs) if (isWatchOsPlatform(e.platform)) ids.add(e.id);
  return ids;
}

type FormFactor = DeviceSystemInfo["formFactor"];
const computers = { server: "server", desktop: "desktop", laptop: "laptop", mini: "mini" } as const;
function deviceIcon(kind: DeviceClientKind, shape?: FormFactor): KuloIconName {
  if (kind === "watchos") return "watch";
  if (kind === "ios" || kind === "android") {
    if (shape === "tablet") return "tablet";
    return kind === "ios" ? "smartphone" : "android-phone";
  }
  return shape && shape !== "tablet" && shape !== "phone" ? computers[shape] : "devices";
}
export function DeviceTypeIcon({ kind, size, formFactor }: { kind: DeviceClientKind; size: number; formFactor?: FormFactor }) {
  return <KuloIcon name={deviceIcon(kind, formFactor)} size={size} />;
}

export function WatchMessageSourceBadge() {
  const { t } = useI18n();
  return <Chip className="kulo-message-device-source" size="sm" variant="soft"><DeviceTypeIcon kind="watchos" size={14} /><Chip.Label><span className="sr-only">{t("消息来源：", "Message from ")}</span>Apple Watch</Chip.Label></Chip>;
}

export interface OrderableDevice { id: string; name: string; online: boolean; kind?: string; clusterRole?: string }
const isHub = (d: OrderableDevice) => d.kind === "local" || d.clusterRole === "primary" || d.id === "local";

export function orderDevices<T extends OrderableDevice>(devices: readonly T[], { currentDeviceId, preferHub = false, sortByName = false }: { currentDeviceId?: string; preferHub?: boolean; sortByName?: boolean } = {}): T[] {
  return devices.map((device, index) => ({ device, index })).sort((a, b) => {
    const aCur = Boolean(currentDeviceId && a.device.id === currentDeviceId);
    const bCur = Boolean(currentDeviceId && b.device.id === currentDeviceId);
    if (aCur !== bCur) return aCur ? -1 : 1;
    if (a.device.online !== b.device.online) return a.device.online ? -1 : 1;
    if (preferHub && isHub(a.device) !== isHub(b.device)) return isHub(a.device) ? -1 : 1;
    if (sortByName) {
      const cmp = a.device.name.localeCompare(b.device.name);
      if (cmp !== 0) return cmp;
    }
    return a.index - b.index;
  }).map((entry) => entry.device);
}

export const formatDeviceLabel = (name: string, isCurrent: boolean): string => (isCurrent ? tr(`本机 · ${name}`, `This device · ${name}`) : name);
export const DeviceStatusDot = ({ online, className }: { online: boolean; className?: string }) =>
  <span aria-hidden="true" data-online={online} className={className ? `kulo-device-presence-dot ${className}` : "kulo-device-presence-dot"} />;

export function DevicePresence({ online, showOnlineText = true, className }: { online: boolean; showOnlineText?: boolean; className?: string }) {
  const { t } = useI18n();
  const label = online ? t("在线", "Online") : t("离线", "Offline");
  return (
    <span className={className ? `kulo-device-presence ${className}` : "kulo-device-presence"}>
      <DeviceStatusDot online={online} />
      <span className={showOnlineText || !online ? undefined : "sr-only"}>{label}</span>
    </span>
  );
}

export function DeviceName({ name, isCurrent = false, singleLine = false, className }: { name: string; isCurrent?: boolean; singleLine?: boolean; className?: string }) {
  const { t } = useI18n();
  const base = singleLine ? "kulo-device-name kulo-device-name--single" : "kulo-device-name";
  return (
    <span className={className ? `${base} ${className}` : base}>
      {isCurrent && <span className="kulo-device-local-tag">{t("本机", "This device")}</span>}
      <span className={singleLine ? "min-w-0 truncate" : undefined}>{name}</span>
    </span>
  );
}
