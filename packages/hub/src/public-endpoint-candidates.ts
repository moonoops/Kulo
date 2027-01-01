import { BlockList, isIP } from "node:net";
import os from "node:os";
import * as P from "@kulo/protocol";
import { stripBrackets } from "./net-policy.js";

type Cand = P.MobileConnectionCandidate;
const hostFamilyRank = (host: string) => {
  if (host.includes(":")) return 0;
  const parsed = P.validatePublicHost(host);
  return parsed.ok && parsed.kind === "domain" ? 1 : 2;
};
const originFamilyRank = (origin: string, route: P.ConnectionRoute) => {
  if (route !== "public" && route !== "relay") return 0;
  try {
    const h = stripBrackets(new URL(origin).hostname);
    return hostFamilyRank(h);
  } catch { return 2; }
};
export const publicHost = (v: unknown) => { const c = P.validatePublicHost(v); return c.ok ? c.host : undefined; };
export const publicIps = (addrs: readonly string[] = []) =>
  [...new Set(addrs.flatMap((a) => { const c = P.validatePublicHost(a); return c.ok && c.kind !== "domain" ? [c.host] : []; }))]
    .sort((a, b) => hostFamilyRank(a) - hostFamilyRank(b) || a.localeCompare(b, "en"));
export const publicOrigin = (h: string, p: number) => new URL(`https://${h.includes(":") ? `[${h}]` : h}:${p}`).origin;

export function configuredPublicOrigins(cfg: P.NodePublicAccessConfig | undefined, detected: (string | undefined)[]) {
  const port = cfg?.externalPort ?? cfg?.port;
  if (!cfg || port === undefined || P.isDisallowedPublicPort(port)) return [];
  return [...new Set((cfg.customHost !== undefined ? [cfg.customHost] : detected).flatMap((r) => { const h = publicHost(r); return h ? [publicOrigin(h, port)] : []; }))];
}

export function orderedCandidates(entries: Cand[]): Cand[] {
  const seen = new Set<string>();
  return entries
    .map((c) => ({ ...c, tlsPinned: c.tlsPinned ?? true, priority: P.CONNECTION_ROUTE_PRIORITY[c.route] }))
    .sort((a, b) =>
      a.priority - b.priority ||
      originFamilyRank(a.origin, a.route) - originFamilyRank(b.origin, b.route) ||
      a.origin.localeCompare(b.origin, "en") ||
      (a.relayNodeId ?? "").localeCompare(b.relayNodeId ?? "", "en"))
    .filter((c) => { const k = `${c.route}\0${c.origin}`; return !seen.has(k) && (seen.add(k), true); });
}

export const isDirectMobileEndpoint = (v: unknown): v is Cand =>
  P.isPeerConnectionEndpoint(v) && (v.route === "lan" || v.route === "tailscale") && v.origin.startsWith("https://") && v.tlsPinned !== false;

function tlsFromUrls(urls: readonly string[], legacyPub: boolean): Cand[] {
  return urls.flatMap<Cand>((origin) => {
    if (!P.isValidClusterOrigin(origin) || !origin.startsWith("https://")) return [];
    const u = new URL(origin), h = stripBrackets(u.hostname), r = h.endsWith(".ts.net") ? "tailscale" : P.classifyIpAddress(h);
    if (r === "lan" || r === "tailscale") return [{ route: r, origin }];
    if (/\.(?:local|lan|internal|home\.arpa)$/u.test(h)) return [{ route: "lan", origin }];
    return legacyPub && publicHost(h) && !P.isDisallowedPublicPort(Number(u.port || 443)) ? [{ route: "public", origin }] : [];
  });
}

export function standbyEndpoints(cfg: P.NodePublicAccessConfig | undefined, detected: string[], urls: readonly string[], direct: readonly Cand[] = []) {
  const ext = cfg?.enabled ? configuredPublicOrigins(cfg, detected) : [];
  return clusterEndpointCandidates([...direct.filter(isDirectMobileEndpoint), ...tlsFromUrls(urls, !cfg), ...ext.map((origin) => ({ route: "public" as const, origin }))]);
}

export function clusterEndpointCandidates(entries: Cand[]) {
  const ord = orderedCandidates(entries);
  if (ord.length <= 64) return ord;
  const pick = new Set<Cand>();
  for (const r of new Set(ord.map((c) => c.route))) pick.add(ord.find((c) => c.route === r)!);
  for (const c of ord) { if (pick.size === 64) break; pick.add(c); }
  return ord.filter((c) => pick.has(c));
}

export function directRelayTargets(cands: Cand[]): P.RelayDirectTarget[] {
  return orderedCandidates(cands).flatMap((c) => {
    if (c.route !== "lan" && c.route !== "tailscale") return [];
    const u = new URL(c.origin);
    return u.protocol === "https:" ? [{ transport: c.route, host: stripBrackets(u.hostname), port: Number(u.port || 443) }] : [];
  }).sort((a, b) => Number(a.transport === "lan") - Number(b.transport === "lan"));
}

function sharesSubnet(a: readonly string[], b: readonly string[], ifaces: os.NetworkInterfaceInfo[]) {
  const bl = new BlockList();
  for (const ip of a) {
    const f = isIP(ip);
    if (!f) continue;
    const cidr = ifaces.find((e) => e.address === ip)?.cidr;
    const pfx = cidr ? Number(cidr.split("/")[1]) : P.classifyIpAddress(ip) === "lan" ? (f === 6 ? 7 : ip.startsWith("10.") ? 8 : ip.startsWith("172.") ? 12 : 16) : (f === 4 ? 24 : 64);
    bl.addSubnet(ip, pfx, f === 4 ? "ipv4" : "ipv6");
  }
  return b.some((ip) => isIP(ip) !== 0 && bl.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6"));
}

export function independentVantage(env: P.EnvNodeDescriptor, local: P.InterconnectedDevice, localPubIps: string[], sshHost?: string) {
  const lan = (ips: readonly string[] = []) => ips.filter((ip) => P.classifyIpAddress(ip) === "lan");
  const lLan = lan(local.info?.ips), rLan = lan(env.info?.ips);
  const lPub = publicIps([...localPubIps, ...(local.info?.ips ?? [])]);
  const pPub = publicIps([...(env.publicIps ?? []), ...(env.info?.ips ?? [])]);
  const ifaces = Object.values(os.networkInterfaces()).flatMap((e) => e ?? []);
  if (sharesSubnet(lPub, pPub, ifaces)) return false;
  if (lPub.some((ip) => pPub.some((o) => isIP(ip) === isIP(o)))) return true;
  return !sharesSubnet(lLan, rLan, ifaces) &&
    Boolean(sshHost || pPub.length || lLan.some((ip) => rLan.some((o) => isIP(ip) === isIP(o))));
}

/** True when a client IP (or probe-resolved IP) belongs to the Hub's local network/same IPv6 prefix
 * or a non-public address space (LAN/link-local/Tailscale/CGNAT), so reaching the Hub from it does
 * not prove external public reachability. Loopback is excluded for local test harnesses. */
export function isLocalNetworkClientAddress(
  rawIp: string | undefined,
  localLanIps: readonly string[] = [],
  localPubIps: readonly string[] = [],
  origin?: string,
): boolean {
  if (!rawIp) return false;
  const ip = P.normalizeIp(rawIp);
  if (!ip || ip === "127.0.0.1" || ip === "::1") return false;
  if (P.classifyIpAddress(ip) !== "public") return true;
  let originHost: string | undefined;
  if (origin) {
    try { originHost = stripBrackets(new URL(origin).hostname); } catch { /* ignore */ }
  }
  const pubIps = [...new Set([...localPubIps, ...publicIps(localLanIps), ...(originHost && isIP(originHost) ? [originHost] : [])])];
  const ifaces = Object.values(os.networkInterfaces()).flatMap((e) => e ?? []);
  if (ip.includes(":")) return sharesSubnet(pubIps.filter((a) => a.includes(":")), [ip], ifaces);
  const lanIps = localLanIps.filter((a) => P.classifyIpAddress(a) === "lan");
  return sharesSubnet(lanIps, [ip], ifaces) || pubIps.includes(ip);
}

export function standbyMobileHubs(topo: P.ClusterTopology | undefined, pubOrigins: ReadonlyMap<string, string[]>): P.MobileClusterHubInfo[] {
  return (topo?.hubs ?? []).flatMap((h) => {
    const pin = P.isValidSpkiSha256(h.mobile?.spkiSHA256) ? h.mobile.spkiSHA256 : h.spkiSHA256;
    if (h.role !== "standby" || !P.isValidSpkiSha256(pin)) return [];
    const decl = h.spkiSHA256 === undefined || h.spkiSHA256 === pin ? [...(h.endpoints ?? []), ...tlsFromUrls(h.urls, !h.endpoints && !h.mobile)] : [];
    const ext = pubOrigins.get(h.nodeId);
    const cands = [...(h.mobile?.spkiSHA256 === pin ? h.mobile.candidates : []), ...decl]
      .filter((e) => P.isPeerConnectionEndpoint(e) && e.origin.startsWith("https://") && e.tlsPinned !== false && (ext === undefined || e.route !== "public"));
    if (ext) cands.push(...ext.map((origin) => ({ route: "public" as const, origin })));
    return [{ nodeId: h.nodeId, name: h.name, role: h.role, priority: h.priority, spkiSHA256: pin, candidates: orderedCandidates(cands) }];
  });
}
