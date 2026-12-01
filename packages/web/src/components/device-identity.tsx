import { Chip } from "@heroui/react";
import { isWatchOsPlatform, type DeviceClientKind, type DeviceConnectionMode, type EnvNodeDescriptor, type InterconnectedDevice } from "@kulo/protocol";
import { KuloIcon } from "../kulo-icon";
import type { KuloIconName } from "../kulo-icons";
import { translate as translateText, useI18n } from "../kulo-i18n";

export function deviceDisplayKind(device: Pick<InterconnectedDevice, "deviceKind" | "info">): DeviceClientKind {
  const platform = device.info?.platform.trim().toLowerCase();
  // Older Hubs classified every non-iOS mobile peer as Android.
  if (platform === "watchos" || device.deviceKind === "watchos") return "watchos";
  if (device.deviceKind === "ios" || device.deviceKind === "android") return device.deviceKind;
  return platform === "ios" || platform === "android" ? platform : "computer";
}

export function watchDeviceIds(
  paired: readonly Pick<InterconnectedDevice, "id" | "deviceKind" | "info">[] | undefined,
  envs: readonly Pick<EnvNodeDescriptor, "id" | "platform">[],
): Set<string> {
  const ids = new Set<string>();
  for (const device of paired ?? []) if (deviceDisplayKind(device) === "watchos") ids.add(device.id);
  for (const env of envs) if (isWatchOsPlatform(env.platform)) ids.add(env.id);
  return ids;
}

const deviceIcons: Record<DeviceClientKind, KuloIconName> = {
  computer: "devices", android: "smartphone", ios: "smartphone", watchos: "watch",
};

export function DeviceTypeIcon({ kind, size }: { kind: DeviceClientKind; size: number }) {
  return <KuloIcon name={deviceIcons[kind]} size={size} />;
}

export function WatchConnectionBadge({ mode }: { mode?: DeviceConnectionMode }) {
  const { t } = useI18n();
  let label: string;
  switch (mode) {
    case "direct-lan":
    case "direct-public":
    case "direct-relay":
      label = t("直连", "Direct");
      break;
    case "companion-relay":
      label = t("经 iPhone 中继", "Via iPhone");
      break;
    default:
      return null;
  }
  return <Chip size="sm" variant="soft"><Chip.Label>{label}</Chip.Label></Chip>;
}

export function WatchMessageSourceBadge() {
  const { t } = useI18n();
  return <Chip className="kulo-message-device-source" size="sm" variant="soft">
    <DeviceTypeIcon kind="watchos" size={14} />
    <Chip.Label><span className="sr-only">{t("消息来源：", "Message from ")}</span>Apple Watch</Chip.Label>
  </Chip>;
}

export interface OrderableDevice {
  id: string;
  name: string;
  online: boolean;
  kind?: string;
  clusterRole?: string;
}

export function orderDevices<T extends OrderableDevice>(
  devices: readonly T[],
  options?: {
    currentDeviceId?: string;
    preferHub?: boolean;
    sortByName?: boolean;
  },
): T[] {
  const currentDeviceId = options?.currentDeviceId;
  const preferHub = options?.preferHub ?? false;
  const sortByName = options?.sortByName ?? false;
  return devices
    .map((device, index) => ({ device, index }))
    .sort((a, b) => {
      const aCurrent = Boolean(currentDeviceId && a.device.id === currentDeviceId);
      const bCurrent = Boolean(currentDeviceId && b.device.id === currentDeviceId);
      if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
      if (a.device.online !== b.device.online) return a.device.online ? -1 : 1;
      if (preferHub) {
        const aHub = a.device.kind === "local" || a.device.clusterRole === "primary" || a.device.id === "local";
        const bHub = b.device.kind === "local" || b.device.clusterRole === "primary" || b.device.id === "local";
        if (aHub !== bHub) return aHub ? -1 : 1;
      }
      if (sortByName) {
        const byName = a.device.name.localeCompare(b.device.name);
        if (byName !== 0) return byName;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.device);
}

export function formatDeviceLabel(name: string, isCurrent: boolean): string {
  return isCurrent ? translateText(`本机 · ${name}`, `This device · ${name}`) : name;
}

export function DeviceStatusDot({ online, className }: { online: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-online={online}
      className={className ? `kulo-device-presence-dot ${className}` : "kulo-device-presence-dot"}
    />
  );
}

export function DevicePresence({ online, showOnlineText = true, className }: {
  online: boolean;
  showOnlineText?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const label = online ? t("在线", "Online") : t("离线", "Offline");
  return (
    <span className={className ? `kulo-device-presence ${className}` : "kulo-device-presence"}>
      <DeviceStatusDot online={online} />
      {showOnlineText || !online ? <span>{label}</span> : <span className="sr-only">{label}</span>}
    </span>
  );
}

export function DeviceName({ name, isCurrent = false, singleLine = false, className }: {
  name: string;
  isCurrent?: boolean;
  singleLine?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  if (singleLine) {
    return (
      <span className={className ? `kulo-device-name kulo-device-name--single ${className}` : "kulo-device-name kulo-device-name--single"}>
        {isCurrent && <span className="kulo-device-local-tag">{t("本机", "This device")}</span>}
        <span className="min-w-0 truncate">{name}</span>
      </span>
    );
  }
  return (
    <span className={className ? `kulo-device-name ${className}` : "kulo-device-name"}>
      {isCurrent && <span className="kulo-device-local-tag">{t("本机", "This device")}</span>}
      <span>{name}</span>
    </span>
  );
}
