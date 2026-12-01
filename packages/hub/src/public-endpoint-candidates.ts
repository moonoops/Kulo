import { BlockList, isIP } from "node:net";
import os from "node:os";
import {
  classifyIpAddress, CONNECTION_ROUTE_PRIORITY, isDisallowedPublicPort, isPeerConnectionEndpoint,
  isValidClusterOrigin, isValidSpkiSha256, validatePublicHost,
  type ClusterTopology, type EnvNodeDescriptor, type InterconnectedDevice, type MobileClusterHubInfo,
  type MobileConnectionCandidate, type NodePublicAccessConfig, type RelayDirectTarget,
} from "@kulo/protocol";

export function publicHost(value: unknown): string | undefined {
  const checked = validatePublicHost(value);
  return checked.ok ? checked.host : undefined;
}

export function publicIps(addresses: readonly string[] = []): string[] {
  return [...new Set(addresses.flatMap(address => {
    const checked = validatePublicHost(address);
    return checked.ok && checked.kind !== "domain" ? [checked.host] : [];
  }))].sort();
}

export function publicOrigin(host: string, port: number): string {
  return new URL(`https://${host.includes(":") ? `[${host}]` : host}:${port}`).origin;
}

export function configuredPublicOrigins(config: NodePublicAccessConfig | undefined, detectedHosts: (string | undefined)[]): string[] {
  if (!config || isDisallowedPublicPort(config.externalPort ?? config.port)) return [];
  const hosts = config.customHost !== undefined ? [config.customHost] : detectedHosts;
  return [...new Set(hosts.flatMap(raw => {
    const host = publicHost(raw);
    return host ? [publicOrigin(host, config.externalPort ?? config.port)] : [];
  }))];
}

export function orderedCandidates(entries: MobileConnectionCandidate[]): MobileConnectionCandidate[] {
  const seen = new Set<string>();
  return entries.map(c => ({ ...c, tlsPinned: c.tlsPinned ?? true, priority: CONNECTION_ROUTE_PRIORITY[c.route] }))
    .sort((a, b) => a.priority - b.priority || a.origin.localeCompare(b.origin, "en") ||
      (a.relayNodeId ?? "").localeCompare(b.relayNodeId ?? "", "en")).filter(c => {
      const key = `${c.route}\0${c.origin}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function isDirectMobileEndpoint(value: unknown): value is MobileConnectionCandidate {
  return isPeerConnectionEndpoint(value) && (value.route === "lan" || value.route === "tailscale") &&
    value.origin.startsWith("https://") && value.tlsPinned !== false;
}

function tlsCandidatesFromUrls(urls: readonly string[], includeLegacyPublic: boolean): MobileConnectionCandidate[] {
  return urls.flatMap<MobileConnectionCandidate>(origin => {
    if (!isValidClusterOrigin(origin) || !origin.startsWith("https://")) return [];
    const url = new URL(origin), host = url.hostname.replace(/^\[|\]$/gu, "");
    const route = host.endsWith(".ts.net") ? "tailscale" : classifyIpAddress(host);
    if (route === "lan" || route === "tailscale") return [{ route, origin }];
    if (/\.(?:local|lan|internal|home\.arpa)$/u.test(host)) return [{ route: "lan", origin }];
    return includeLegacyPublic && publicHost(host) && !isDisallowedPublicPort(Number(url.port || 443)) ? [{ route: "public", origin }] : [];
  });
}

export function standbyEndpoints(
  config: NodePublicAccessConfig | undefined, detectedHosts: string[], urls: readonly string[],
  mobileDirectEndpoints: readonly MobileConnectionCandidate[] = [],
): MobileConnectionCandidate[] {
  const external = config?.enabled ? configuredPublicOrigins(config, detectedHosts) : [];
  // The peer's ordinary listenPort serves HTTP. Only known TLS origins can supply LAN or Tailscale ports.
  return clusterEndpointCandidates([...mobileDirectEndpoints.filter(isDirectMobileEndpoint), ...tlsCandidatesFromUrls(urls, !config),
    ...external.map(origin => ({ route: "public" as const, origin }))]);
}

/** The cluster wire format permits 64 origins. Preserve a way onto each available transport. */
export function clusterEndpointCandidates(entries: MobileConnectionCandidate[]): MobileConnectionCandidate[] {
  const ordered = orderedCandidates(entries);
  if (ordered.length <= 64) return ordered;
  const selected = new Set<MobileConnectionCandidate>();
  for (const route of new Set(ordered.map(c => c.route))) selected.add(ordered.find(c => c.route === route)!);
  for (const candidate of ordered) {
    if (selected.size === 64) break;
    selected.add(candidate);
  }
  return ordered.filter(c => selected.has(c));
}

export function directRelayTargets(candidates: MobileConnectionCandidate[]): RelayDirectTarget[] {
  return orderedCandidates(candidates).flatMap(c => {
    if (c.route !== "lan" && c.route !== "tailscale") return [];
    const url = new URL(c.origin);
    if (url.protocol !== "https:") return [];
    return [{ transport: c.route, host: url.hostname.replace(/^\[|\]$/gu, ""), port: Number(url.port || 443) }];
  }).sort((a, b) => Number(a.transport === "lan") - Number(b.transport === "lan"));
}

function sharesSubnet(first: readonly string[], second: readonly string[], interfaces: os.NetworkInterfaceInfo[]): boolean {
  const networks = new BlockList();
  for (const ip of first) {
    const family = isIP(ip);
    if (!family) continue;
    const cidr = interfaces.find(entry => entry.address === ip)?.cidr;
    let prefix = family === 4 ? 24 : 64;
    if (cidr) prefix = Number(cidr.split("/")[1]);
    else if (classifyIpAddress(ip) === "lan") {
      // Without an interface mask, another address in the private allocation can still be on this LAN.
      prefix = family === 6 ? 7 : ip.startsWith("10.") ? 8 : ip.startsWith("172.") ? 12 : 16;
    }
    networks.addSubnet(ip, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return second.some(ip => isIP(ip) !== 0 && networks.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6"));
}

export function independentVantage(env: EnvNodeDescriptor, local: InterconnectedDevice, localPublicIps: string[], sshHost?: string): boolean {
  const lan = (ips: readonly string[] = []) => ips.filter(ip => classifyIpAddress(ip) === "lan");
  const localLan = lan(local.info?.ips), remoteLan = lan(env.info?.ips), peerPublic = publicIps(env.publicIps);
  const interfaces = Object.values(os.networkInterfaces()).flatMap(entries => entries ?? []);
  if (sharesSubnet(localLan, remoteLan, interfaces) || sharesSubnet(localPublicIps, peerPublic, interfaces)) return false;
  return !!(sshHost || peerPublic.length || localLan.some(ip => remoteLan.some(other => isIP(ip) === isIP(other))));
}

export function standbyMobileHubs(
  topology: ClusterTopology | undefined, publicOrigins: ReadonlyMap<string, string[]>,
): MobileClusterHubInfo[] {
  return (topology?.hubs ?? []).flatMap(hub => {
    const pin = isValidSpkiSha256(hub.mobile?.spkiSHA256) ? hub.mobile.spkiSHA256 : hub.spkiSHA256;
    if (hub.role !== "standby" || !isValidSpkiSha256(pin)) return [];
    const sharedIdentity = hub.spkiSHA256 === undefined || hub.spkiSHA256 === pin;
    const declared = sharedIdentity ? [...(hub.endpoints ?? []), ...tlsCandidatesFromUrls(hub.urls, !hub.endpoints && !hub.mobile)] : [];
    const external = publicOrigins.get(hub.nodeId);
    const candidates = [...(hub.mobile?.spkiSHA256 === pin ? hub.mobile.candidates : []), ...declared]
      .filter(e => isPeerConnectionEndpoint(e) && e.origin.startsWith("https://") && e.tlsPinned !== false &&
        (external === undefined || e.route !== "public"));
    if (external) candidates.push(...external.map(origin => ({ route: "public" as const, origin })));
    return [{ nodeId: hub.nodeId, name: hub.name, role: hub.role, priority: hub.priority, spkiSHA256: pin,
      candidates: orderedCandidates(candidates) }];
  });
}
