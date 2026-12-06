import { isPeerConnectionEndpoint as isPeer, type DeviceInterconnectionView } from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { translate as t } from "../../kulo-i18n";
import { isPrimaryDevice, isShareableHubUrl } from "./device-api";

const ipv4 = (a: string) => {
  const p = /^\d{1,3}(\.\d{1,3}){3}$/.test(a) ? a.split(".").map(Number) : undefined;
  return p?.every((n) => n <= 255) ? p : undefined;
};
function priority(a: string): number {
  const p = ipv4(a);
  if (!p) return a.includes(":") ? (/^(fe[89ab]|::1$)/i.test(a) ? 4 : 3) : 5;
  const [x, y] = p;
  if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) return 0;
  if (x === 100 && y >= 64 && y <= 127) return 1;
  return x === 127 || !x || (x === 169 && y === 254) || (x === 198 && (y === 18 || y === 19)) ? 4 : 2;
}
export function deviceAddresses(addresses: readonly string[]) {
  const all = [...new Set(addresses)].sort((a, b) => priority(a) - priority(b));
  const rest = all.filter((a) => !ipv4(a));
  return { all, preview: all.slice(0, 2), ipv4: all.filter(ipv4), ipv6: rest.filter((a) => a.includes(":")), other: rest.filter((a) => !a.includes(":")) };
}
export function shareableInvitationOrigin(raw: string): string | undefined {
  if (!isShareableHubUrl(raw)) return;
  const u = new URL(raw);
  if (u.hostname.endsWith(".") && isPeer({ route: "public", origin: u.origin })) u.hostname = u.hostname.slice(0, -1);
  return u.origin;
}
export function deviceInvitationAddresses(view: DeviceInterconnectionView) {
  const urls = new Set(view.hubUrls.map(shareableInvitationOrigin).filter((u): u is string => Boolean(u)));
  const labels = new Map<string, string>();
  for (const d of view.enabled ? view.devices : []) {
    const { publicAccess: pa, publicAccessStatus: st } = d;
    if (!pa?.enabled || !st?.effectiveOrigin || st.state === "disabled" || st.state === "unreachable") continue;
    const primary = isPrimaryDevice(d);
    if (deviceDisplayKind(d) !== "computer" || (!primary && (d.status !== "online" || pa.allowRelay === false || d.publicRelayCapable === false))) continue;
    const url = shareableInvitationOrigin(st.effectiveOrigin);
    if (!url || !isPeer({ route: "public", origin: url }) || (!primary && labels.has(url))) continue;
    urls.add(url);
    labels.set(url, `${primary ? t("公网直连", "Public direct") : t("公网中继", "Public relay")} · ${d.name} · ${url}`);
  }
  return Array.from(urls, (url) => (labels.has(url) ? { url, label: labels.get(url)!, requirePinned: true as const } : { url, label: url }));
}
