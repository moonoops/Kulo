import type { ClusterSyncState, DeviceInterconnectionView as View, InterconnectedDevice as Device, IpFamily, StandbyUpgradeStatus } from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { getLanguage, translate as t } from "../../kulo-i18n";
import { appleDeviceModel } from "./apple-device-models";
import { isPrimaryDevice } from "./device-api";

export function hardwareModel(device: Device) {
  const { info } = device, kind = deviceDisplayKind(device);
  const code = info?.model || (kind === "watchos" && /^Watch\d+,\d+$/.test(info?.cpu ?? "") ? info?.cpu : undefined);
  if (!code) return;
  const apple = kind === "watchos" ? code.startsWith("Watch") : kind === "ios" && /^i(?:Pad|Phone|Pod)/.test(code);
  return { code, label: apple ? appleDeviceModel(code) : code };
}

export function systemName(device: Device) {
  const { info } = device;
  if (info?.osVersion) return info.osVersion;
  const kind = deviceDisplayKind(device);
  if (kind !== "computer") {
    const os = kind === "ios" ? info?.formFactor === "tablet" ? "iPadOS" : "iOS" : kind === "watchos" ? "watchOS" : "Android";
    return [os, info?.release].filter(Boolean).join(" ");
  }
  // Desktop release is the kernel release, which is not the product version.
  const platform = info?.platform.toLowerCase();
  if (platform === "win32" || platform === "windows") return "Windows";
  if (platform === "darwin" || platform === "macos") return "macOS";
  return platform === "linux" ? "Linux" : info?.platform;
}

const pad2 = (v: number) => String(v).padStart(2, "0");

export function deviceTime(at?: number, compact = false) {
  if (!at || !Number.isFinite(new Date(at).getTime())) return t("暂无记录", "No record");
  const date = new Date(at);
  if (compact) {
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit", hour12: false });
    }
    return date.toLocaleDateString(getLanguage(), { month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric" });
  }
  const off = -date.getTimezoneOffset();
  const absOff = Math.abs(off);
  const zone = `UTC${off < 0 ? "-" : "+"}${pad2(Math.floor(absOff / 60))}:${pad2(absOff % 60)}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${zone}`;
}

export type StandbySyncState = Exclude<ClusterSyncState, "pending">;

export function standbySyncState(d: Device, view: View): StandbySyncState | undefined {
  if (!view.enabled || view.hubError || d.status !== "online" || isPrimaryDevice(d) || d.clusterRole !== "standby") return;
  const s = d.syncStatus;
  if (s?.state === "error" || s?.vaultPending) return "error";
  // Older peers do not report promotion readiness. Only trust evidence of a
  // committed snapshot, including while the next increment is in flight.
  const committed = s && s.state !== "pending" && (s.syncedGeneration ?? 0) > 0 && (s.syncedAt ?? 0) > 0;
  return (s?.canPromote ?? committed) ? "synced" : "syncing";
}

export function syncLabel(state: StandbySyncState) {
  switch (state) {
    case "synced": return t("已完成", "Complete");
    case "syncing": return t("同步中", "Syncing");
    case "error": return t("失败", "Failed");
  }
}

export function standbyUpgradeLabel(phase: StandbyUpgradeStatus["phase"]) {
  switch (phase) {
    case "preparing": return t("正在准备", "Preparing");
    case "downloading": return t("正在下载", "Downloading");
    case "verifying": return t("正在校验", "Verifying");
    case "probing": return t("正在验证连接", "Checking connection");
    case "waiting": return t("等待任务完成", "Waiting for tasks");
    case "switching": return t("正在切换", "Switching over");
    case "failed": return t("备用主机升级失败。", "Standby upgrade failed. ");
    case "cancelled": return t("升级已取消", "Upgrade cancelled");
  }
}

export function nodeRole(d: Device, view: View) {
  const role = isPrimaryDevice(d) ? t("主机", "Host") : d.clusterRole === "standby" ? t("备用主机", "Standby host") : undefined;
  return [role, view.currentDeviceKnown !== false && d.id === view.currentDeviceId && t("本机", "This device")].filter(Boolean).join(" · ");
}

export function ipFamilyLabel(family?: IpFamily): "IPv4" | "IPv6" | undefined {
  return family === "ipv6" ? "IPv6" : family === "ipv4" ? "IPv4" : undefined;
}

export function isWatchCompanionPath(d: Device): boolean {
  if (deviceDisplayKind(d) !== "watchos") return false;
  return Boolean(d.viaCompanion || (d.connectionMode === "companion-relay" && !d.transportRoute));
}

export function edgeIpFamily(d: Device, view: View, children?: readonly DeviceBranch[]): IpFamily | undefined {
  if (isPrimaryDevice(d) || !view.enabled || view.hubError || d.status !== "online") return undefined;
  if (isWatchCompanionPath(d)) return undefined;
  if (d.ipFamily) return d.ipFamily;
  return children?.find((c) => c.device.status === "online" && c.device.transportRoute === "relay" && c.device.relayIpFamily)?.device.relayIpFamily;
}

export function hopIpFamily(path: readonly Device[], index: number, view: View): IpFamily | undefined {
  if (index <= 0) return undefined;
  const d = path[index];
  if (!d || isPrimaryDevice(d) || !view.enabled || view.hubError || d.status !== "online") return undefined;
  if (isWatchCompanionPath(d)) return undefined;
  if (d.ipFamily) return d.ipFamily;
  const next = path[index + 1];
  if (next && next.status === "online" && next.transportRoute === "relay" && next.relayNodeId === d.id && next.relayIpFamily) {
    return next.relayIpFamily;
  }
  return undefined;
}

export function routeBaseLabel(d: Device, view: View) {
  if (isPrimaryDevice(d) || !view.enabled) return;
  if (view.hubError) return t("主机不可达", "Host unreachable");
  if (d.status === "pending") return t("等待接入", "Pending");
  if (d.status !== "online") return t("已断开", "Disconnected");
  if (isWatchCompanionPath(d)) return t("经 iPhone 中继", "Via iPhone");
  switch (d.transportRoute) {
    case "lan": return t("局域网直连", "LAN direct");
    case "tailscale": return "Tailscale";
    case "public": return t("公网直连", "Public direct");
    case "relay": return t("公网中继", "Public relay");
    case "p2p": return d.p2pPath === "direct" ? t("P2P 直连", "P2P direct") : d.p2pPath === "turn" ? t("TURN 中继", "TURN relay") : "P2P";
    default: return t("路径未知", "Unknown path");
  }
}

export function routeLabel(d: Device, view: View, children?: readonly DeviceBranch[]) {
  const base = routeBaseLabel(d, view);
  if (!base) return undefined;
  const fam = ipFamilyLabel(edgeIpFamily(d, view, children));
  return fam ? `${base} · ${fam}` : base;
}

export interface DeviceBranch { device: Device; children: DeviceBranch[] }

// An active relay can itself carry an iPhone with a Watch. A pairing or a configured
// public endpoint alone is never evidence of an intermediate hop.
export function buildTopology(view: View, selectedId?: string) {
  const devices = view.devices.filter((d) => view.enabled || isPrimaryDevice(d) || d.clusterRole === "standby");
  const primary = devices.find(isPrimaryDevice);
  const nodes = new Map(devices.map((device) => [device.id, { device, children: [] } as DeviceBranch]));
  const current = view.currentDeviceKnown !== false ? nodes.get(view.currentDeviceId)?.device : undefined;
  const selected = (selectedId && nodes.get(selectedId)?.device) || current || primary || devices[0];
  const branches: DeviceBranch[] = [];
  const parent = new Map<string, Device>();
  for (const branch of nodes.values()) {
    const d = branch.device;
    if (d === primary) continue;
    let hop: DeviceBranch | undefined;
    if (primary?.status === "online" && view.enabled && !view.hubError && d.status === "online") {
      if (isWatchCompanionPath(d) && d.companionDeviceId) {
        const phone = nodes.get(d.companionDeviceId);
        if (phone && deviceDisplayKind(phone.device) === "ios" && phone.device.info?.formFactor !== "tablet") hop = phone;
      } else if (d.transportRoute === "relay" && d.relayNodeId) {
        const relay = nodes.get(d.relayNodeId);
        if (relay && relay.device !== primary && deviceDisplayKind(relay.device) === "computer" && relay.device.transportRoute !== "relay") hop = relay;
      }
    }
    if (hop && hop !== branch && hop.device.status === "online") {
      hop.children.push(branch);
      parent.set(d.id, hop.device);
    } else branches.push(branch);
  }
  branches.sort((a, b) => Number(b.device.clusterRole === "standby") - Number(a.device.clusterRole === "standby"));
  const path: Device[] = [];
  for (let d: Device | undefined = selected; d; d = parent.get(d.id)) path.unshift(d);
  if (primary && selected !== primary && selected?.status === "online" && !view.hubError && view.enabled) path.unshift(primary);
  return { primary, branches, selected, path };
}
