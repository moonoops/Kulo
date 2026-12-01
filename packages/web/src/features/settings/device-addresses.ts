import { isPeerConnectionEndpoint, type DeviceInterconnectionView } from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { translate as t } from "../../kulo-i18n";
import { isShareableHubUrl } from "./device-api";

function ipv4Parts(address: string): number[] | undefined {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return;
  const parts = address.split(".").map(Number);
  return parts.every((part) => part <= 255) ? parts : undefined;
}

function addressPriority(address: string): number {
  const parts = ipv4Parts(address);
  if (parts) {
    const [first, second] = parts;
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) return 0;
    if (first === 100 && second >= 64 && second <= 127) return 1;
    if (first === 127 || first === 0 || (first === 169 && second === 254) || (first === 198 && (second === 18 || second === 19))) return 4;
    return 2;
  }
  if (address.includes(":")) return /^(fe[89ab]|::1$)/i.test(address) ? 4 : 3;
  return 5;
}

export function deviceAddresses(addresses: readonly string[]) {
  // Keep every address available while moving LAN addresses ahead of virtual interfaces.
  const all = [...new Set(addresses)].sort((left, right) => addressPriority(left) - addressPriority(right));
  return {
    all,
    preview: all.slice(0, 2),
    ipv4: all.filter((address) => ipv4Parts(address)),
    ipv6: all.filter((address) => !ipv4Parts(address) && address.includes(":")),
    other: all.filter((address) => !ipv4Parts(address) && !address.includes(":")),
  };
}

export function shareableInvitationOrigin(raw: string): string | undefined {
  if (!isShareableHubUrl(raw)) return;
  const url = new URL(raw);
  // The Hub treats an absolute public DNS name and its ordinary spelling as the same TLS endpoint.
  if (url.hostname.endsWith(".") && isPeerConnectionEndpoint({ route: "public", origin: url.origin })) {
    url.hostname = url.hostname.slice(0, -1);
  }
  return url.origin;
}

export function deviceInvitationAddresses(view: DeviceInterconnectionView) {
  const urls = new Set(view.hubUrls.map(shareableInvitationOrigin).filter((url) => url !== undefined));
  const publicLabels = new Map<string, string>();
  if (view.enabled) {
    for (const device of view.devices) {
      const { publicAccess: config, publicAccessStatus: status } = device;
      if (!config?.enabled || !status?.effectiveOrigin || status.state === "disabled" || status.state === "unreachable") continue;
      const primary = device.kind === "local" || device.clusterRole === "primary";
      if (deviceDisplayKind(device) !== "computer") continue;
      if (!primary && (device.status !== "online" || device.publicRelayCapable === false || config.allowRelay === false)) continue;
      const url = shareableInvitationOrigin(status.effectiveOrigin);
      if (!url || !isPeerConnectionEndpoint({ route: "public", origin: url })) continue;
      // Two nodes advertising the same origin are one selectable destination. Prefer the host's own label.
      if (!primary && publicLabels.has(url)) continue;
      urls.add(url);
      const label = primary ? t("公网直连", "Public direct") : t("公网中继", "Public relay");
      publicLabels.set(url, `${label} · ${device.name} · ${url}`);
    }
  }
  return Array.from(urls, (url) => {
    const label = publicLabels.get(url);
    return label ? { url, label, requirePinned: true as const } : { url, label: url };
  });
}
