import os from "node:os";
import { BlockList, type Socket } from "node:net";
import { execFileSync } from "node:child_process";
import { classifyIpAddress, ipFamilyOf, normalizeDeviceIp, normalizeIp, validatePublicHost, type DeviceTransport } from "@kulo/protocol";

interface NetAddr { address: string; prefixLength: number; unusable?: boolean; temporary?: boolean; priority?: number }
export interface DeviceNetworkInterface { name: string; active: boolean; lan: boolean; tailscale?: boolean; addresses: NetAddr[] }

const AUX_IFACE = /^(?:lo\d*|docker\d*|veth|virbr|br-[\da-f]+|cni|flannel|kube|utun|tun\d*|tap\d*|wg\d*|awdl|llw|nan|anpi|ap\d)/i;
const PUB_SKIP = /^(?:lo\d*$|loopback|tun|tap|wg|utun|tailscale|wireguard|docker|veth|br-|virbr|cni|flannel|kube|awdl|llw|anpi|ip6tnl|gre|sit\d|vxlan|dummy)/i;
const TUNNELS = new Set(["veth", "tun", "wireguard", "dummy", "gre", "gretap", "ipip", "sit", "ip6tnl", "vxlan"]);
const WIN_NET_SCRIPT =
  "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();" +
  "@{adapters=@(Get-NetAdapter -IncludeHidden|%{@{name=$_.Name;index=$_.ifIndex;description=$_.InterfaceDescription;physical=$_.HardwareInterface;up=$_.Status-eq'Up'}});" +
  "addresses=@(Get-NetIPAddress|%{@{index=$_.InterfaceIndex;address=$_.IPAddress;prefixLength=$_.PrefixLength;state=\"$($_.AddressState)\";suffixOrigin=\"$($_.SuffixOrigin)\";skipAsSource=$_.SkipAsSource}})}|ConvertTo-Json -Depth 4 -Compress";

const tsV6 = (a: string) => normalizeDeviceIp(a)?.startsWith("fd7a:115c:a1e0:") ?? false;
const tsV4 = (a: string) => { const p = a.split(".").map(Number); return p.length === 4 && p[0] === 100 && p[1]! >= 64 && p[1]! <= 127; };
const isTsIp = (a: string) => tsV4(a) || tsV6(a);
const isTs = (n: DeviceNetworkInterface, ok?: ReadonlySet<string>) =>
  !!n.tailscale || /^tailscale(?:\b|\d)/i.test(n.name) || n.addresses.some((e) => tsV6(e.address) || Boolean(ok?.has(normalizeDeviceIp(e.address) ?? "")));

function v6Prefix(addr: string, len: number) {
  const [l = "", r] = addr.split("::"), left = l ? l.split(":") : [], right = r ? r.split(":") : [];
  const w = r !== undefined ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  let bits = Math.max(0, Math.min(128, len));
  return `${w.map((x) => { const c = Math.min(bits, 16); bits -= c; return (parseInt(x, 16) & (c ? 0xffff << (16 - c) : 0)).toString(16); }).join(":")}/${len}`;
}

export function selectDeviceNetworkIps(nets: DeviceNetworkInterface[], confirmed?: ReadonlySet<string>): string[] {
  const ips = new Set<string>();
  for (const net of nets) {
    if (!net.active) continue;
    const ts = isTs(net, confirmed);
    if (!net.lan && !ts) continue;
    const v6 = new Map<string, { address: string; prio: number }>();
    for (const e of net.addresses) {
      if (e.unusable) continue;
      const a = normalizeDeviceIp(e.address);
      if (!a || (ts && !isTsIp(a))) continue;
      if (!a.includes(":")) { ips.add(a); continue; }
      const pfx = v6Prefix(a, e.prefixLength), prio = (e.temporary ? 100 : 0) + (e.priority ?? 1);
      if (prio < (v6.get(pfx)?.prio ?? Infinity)) v6.set(pfx, { address: a, prio });
    }
    for (const e of v6.values()) ips.add(e.address);
  }
  return [...ips];
}

export function parseDarwinNetworkInterfaces(out: string): DeviceNetworkInterface[] {
  const res: DeviceNetworkInterface[] = [], members = new Map<string, string[]>();
  let cur: DeviceNetworkInterface | undefined;
  for (const line of out.split(/\r?\n/)) {
    const hdr = /^([^\s:]+):\s+flags=[\da-f]+<([^>]+)>/i.exec(line);
    if (hdr) {
      const f = hdr[2]!.split(",");
      res.push(cur = { name: hdr[1]!, active: f.includes("UP"), lan: /^(?:en\d+|bridge\d+)$/.test(hdr[1]!) && !f.includes("POINTOPOINT") && !f.includes("LOOPBACK"), addresses: [] });
      continue;
    }
    if (!cur) continue;
    if (/^\s+status:\s+inactive\b/.test(line)) cur.active = false;
    const m = /^\s+member:\s+(\S+)/.exec(line);
    if (m) (members.get(cur.name) ?? members.set(cur.name, []).get(cur.name)!).push(m[1]!);
    const a = /^\s+(inet6?)\s+([^\s%]+)(?:%\S+)?\s+(.*)$/.exec(line);
    if (!a) continue;
    const s = a[3]!;
    cur.addresses.push({
      address: a[2]!, prefixLength: a[1] === "inet6" ? Number(/\bprefixlen\s+(\d+)/.exec(s)?.[1] ?? 64) : 32,
      temporary: /\btemporary\b/.test(s), unusable: /\b(?:deprecated|tentative|duplicated|detached)\b/.test(s), priority: /\bsecured\b/.test(s) ? 0 : 1,
    });
  }
  for (const net of res) if (/^bridge\d+$/.test(net.name)) net.lan &&= (members.get(net.name) ?? []).some((n) => res.some((x) => x.name === n && x.lan && x.active));
  return res;
}

export function selectDevicePublicIps(nets: DeviceNetworkInterface[]): string[] {
  const v4 = new Set<string>(), v6 = new Set<string>();
  for (const net of nets) {
    if (!net.active || PUB_SKIP.test(net.name)) continue;
    const v6ByPrefix = new Map<string, { address: string; prio: number }>();
    for (const e of net.addresses) {
      if (e.unusable) continue;
      const raw = e.address.split("%", 1)[0] ?? "";
      if (classifyIpAddress(raw) !== "public") continue;
      const lit = validatePublicHost(raw);
      if (!lit.ok) continue;
      if (lit.kind === "ipv4") { v4.add(lit.host); continue; }
      const pfx = v6Prefix(lit.host, e.prefixLength), prio = (e.temporary ? 100 : 0) + (e.priority ?? 1);
      const prev = v6ByPrefix.get(pfx);
      if (!prev || prio < prev.prio || (prio === prev.prio && lit.host.localeCompare(prev.address, "en") < 0)) {
        v6ByPrefix.set(pfx, { address: lit.host, prio });
      }
    }
    for (const e of v6ByPrefix.values()) v6.add(e.address);
  }
  return [...[...v6].sort(), ...[...v4].sort()];
}

function collectPublicIpsFromSnapshot(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string[] {
  const v4 = new Set<string>(), v6 = new Set<string>();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (PUB_SKIP.test(name)) continue;
    for (const { address, internal } of addrs ?? []) {
      if (internal || classifyIpAddress(address) !== "public") continue;
      const lit = validatePublicHost(address.split("%", 1)[0]);
      if (lit.ok) (lit.kind === "ipv4" ? v4 : v6).add(lit.host);
    }
  }
  return [...[...v6].sort(), ...[...v4].sort()];
}

export const hasSystemTailscaleInterface = (ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()) =>
  Object.values(ifaces).some((es) => es?.some(({ address, internal }) => !internal && classifyIpAddress(address, [address]) === "tailscale"));

type LinuxIf = {
  ifname: string; flags?: string[]; operstate?: string; link_type?: string; master?: string | number; ifindex?: number; linkinfo?: { info_kind?: string };
  addr_info?: Array<{ local: string; prefixlen: number; temporary?: boolean; deprecated?: boolean; tentative?: boolean; dadfailed?: boolean; preferred_life_time?: number; flags?: string[] }>;
};
export function parseLinuxNetworkInterfaces(out: string): DeviceNetworkInterface[] {
  const recs = JSON.parse(out) as LinuxIf[];
  if (!Array.isArray(recs)) throw new Error("Invalid Linux net response");
  const kind = (e: LinuxIf) => e.linkinfo?.info_kind;
  const phys = (e: LinuxIf) => e.link_type === "ether" && !AUX_IFACE.test(e.ifname) &&
    (!TUNNELS.has(kind(e) ?? "") || (kind(e) === "veth" && /^(?:eth\w*|en\w*|em\d+)$/.test(e.ifname)));
  const up = (e: LinuxIf) => !!e.flags?.includes("UP") && !["DOWN", "LOWERLAYERDOWN", "NOTPRESENT"].includes(e.operstate ?? "");
  return recs.map((e) => ({
    name: e.ifname, active: up(e),
    lan: phys(e) && !e.flags?.includes("POINTOPOINT") &&
      (kind(e) !== "bridge" || recs.some((m) => (m.master === e.ifname || (e.ifindex !== undefined && m.master === e.ifindex)) && phys(m) && up(m) && kind(m) !== "bridge")),
    addresses: (e.addr_info ?? []).map((a) => ({
      address: a.local, prefixLength: a.prefixlen, temporary: a.temporary || a.flags?.includes("temporary"),
      unusable: a.deprecated || a.tentative || a.dadfailed || a.preferred_life_time === 0 || a.flags?.some((f) => ["deprecated", "tentative", "dadfailed"].includes(f)),
    })),
  }));
}

export function parseWindowsNetworkInterfaces(out: string): DeviceNetworkInterface[] {
  const r = JSON.parse(out.replace(/^\uFEFF/, "")) as {
    adapters: Array<{ name: string; index: number; description?: string; physical: boolean; up: boolean }>;
    addresses: Array<{ index: number; address: string; prefixLength: number; state: string; suffixOrigin: string; skipAsSource: boolean }>;
  };
  if (!Array.isArray(r.adapters) || !Array.isArray(r.addresses)) throw new Error("Invalid Windows net response");
  return r.adapters.map((a) => ({
    name: a.name, active: a.up, lan: a.physical, tailscale: /\btailscale\b/i.test(`${a.name} ${a.description ?? ""}`),
    addresses: r.addresses.filter((e) => e.index === a.index).map((e) => ({
      address: e.address, prefixLength: e.prefixLength, unusable: e.state !== "Preferred" || e.skipAsSource, temporary: e.address.includes(":") && e.suffixOrigin === "Random",
    })),
  }));
}

export function fallbackNetworkInterfaces(platform: string, snap: NodeJS.Dict<os.NetworkInterfaceInfo[]>): DeviceNetworkInterface[] {
  const re = platform === "darwin" ? /^en\d+$/ : platform === "win32" ? /^(?:Ethernet|Wi-Fi|WLAN|以太网|本地连接)(?:[ -]?\d+)?$/i : /^(?:eth\w*|en\w*|em\d+|wl\w*|bond\d+|team\d+)$/;
  return Object.entries(snap).map(([name, addrs]) => ({
    name, active: true, lan: re.test(name),
    addresses: (addrs ?? []).filter((e) => !e.internal).map((e) => ({ address: e.address, prefixLength: Number(e.cidr?.split("/")[1] ?? (e.family === "IPv6" ? 64 : 32)) })),
  }));
}

/** Only for non-proxied Env sockets. A reverse SSH tunnel terminates on loopback. */
export function classifyDirectEnvSocket(
  socket: Pick<Socket, "localAddress" | "remoteAddress">,
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>, platform = os.platform(),
): "lan" | "tailscale" | undefined {
  const local = socket.localAddress?.replace(/^::ffff:/i, ""), remote = socket.remoteAddress?.replace(/^::ffff:/i, "");
  if (!local || !remote || local === remote) return;
  const lan = classifyIpAddress(local) === "lan" && classifyIpAddress(remote) === "lan";
  if (!lan && !(isTsIp(local) && isTsIp(remote))) return;
  // Avoid CLI probes during a WebSocket upgrade. An unconfirmed CGNAT address is not a tailnet.
  try { interfaces ??= os.networkInterfaces(); }
  catch (error) {
    console.warn("Env socket interface lookup failed", (error as NodeJS.ErrnoException).code);
    return;
  }
  for (const nic of fallbackNetworkInterfaces(platform, interfaces)) {
    const bound = interfaces[nic.name]?.find((i) => !i.internal && i.address === local);
    if (!bound) continue;
    if (isTs(nic)) return lan ? undefined : "tailscale";
    if (!lan || !nic.lan || !bound.cidr) return;
    const prefix = Number(bound.cidr.split("/")[1]);
    if (!Number.isInteger(prefix) || prefix <= 0 || prefix > (bound.family === "IPv4" ? 32 : 128)) return;
    const net = new BlockList(), family = bound.family === "IPv4" ? "ipv4" : "ipv6";
    net.addSubnet(local, prefix, family);
    if (net.check(remote, family)) return "lan";
  }
}

/** Observe both route classification and live IP family for a non-proxied Env socket.
 * Ignores loopback addresses (e.g. reverse SSH tunnels terminating on 127.0.0.1 / ::1). */
export function observeDirectEnvSocket(
  socket: Pick<Socket, "localAddress" | "remoteAddress">,
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  platform = os.platform(),
): DeviceTransport {
  const transportRoute = classifyDirectEnvSocket(socket, interfaces, platform);
  const remote = socket.remoteAddress ? normalizeIp(socket.remoteAddress) : undefined;
  const ipFamily = remote && remote !== "127.0.0.1" && remote !== "::1" ? ipFamilyOf(remote) : undefined;
  return {
    ...(transportRoute ? { transportRoute } : {}),
    ...(ipFamily ? { ipFamily } : {}),
  };
}

const runCmd = (f: string, a: string[]) => execFileSync(f, a, { encoding: "utf8", timeout: 2_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
const QUERIES: Record<string, [string, string[], (out: string) => DeviceNetworkInterface[]]> = {
  darwin: ["/sbin/ifconfig", ["-aL"], parseDarwinNetworkInterfaces],
  linux: ["ip", ["-j", "-d", "address", "show"], parseLinuxNetworkInterfaces],
  win32: ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_NET_SCRIPT], parseWindowsNetworkInterfaces],
};

function discoverTsIps(platform: string, run: (f: string, a: string[]) => string) {
  const cmds = platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"]
    : platform === "win32" ? [`${process.env.ProgramFiles ?? "C:\\Program Files"}\\Tailscale\\tailscale.exe`, "tailscale.exe", "tailscale"] : ["tailscale"];
  for (const cmd of cmds) {
    try {
      const p = JSON.parse(run(cmd, ["status", "--json"])) as { BackendState?: unknown; TailscaleIPs?: unknown };
      if (p?.BackendState !== "Running" || !Array.isArray(p.TailscaleIPs)) return;
      const ips = p.TailscaleIPs.flatMap((x) => { const a = typeof x === "string" ? normalizeDeviceIp(x) : undefined; return a && isTsIp(a) ? [a] : []; });
      return ips.length ? new Set(ips) : undefined;
    } catch {}
  }
}

export function createDeviceIpCollector(o: {
  platform?: string; interfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>; run?: (f: string, a: string[]) => string;
  now?: () => number; discoverTailscale?: () => ReadonlySet<string> | undefined;
} = {}): () => string[] {
  const { platform = os.platform(), interfaces = os.networkInterfaces, run = runCmd, now = Date.now } = o;
  const getTs = o.discoverTailscale ?? (o.run ? () => undefined : () => discoverTsIps(platform, runCmd));
  let cache: { key: string; exp: number; ips: string[] } | undefined;
  return () => {
    const snap = interfaces(), key = JSON.stringify(snap), t = now();
    if (cache && cache.key === key && cache.exp > t) return [...cache.ips];
    const q = QUERIES[platform];
    let nets: DeviceNetworkInterface[];
    try { nets = q ? q[2](run(q[0], q[1])) : fallbackNetworkInterfaces(platform, snap); }
    catch (e) {
      const { code = "", status, signal } = e instanceof Error ? (e as NodeJS.ErrnoException & { status?: number | null; signal?: string | null }) : {};
      if (!(e instanceof Error) || (!["ENOENT", "EACCES", "EPERM", "ETIMEDOUT", "ENOBUFS"].includes(code) && typeof status !== "number" && signal !== "SIGTERM")) throw e;
      nets = fallbackNetworkInterfaces(platform, snap);
    }
    const needTs = nets.some((e) => /^utun\d+$/i.test(e.name) && e.active && !isTs(e) && e.addresses.some((a) => !a.unusable && tsV4(a.address)));
    const ips = selectDeviceNetworkIps(nets, needTs ? getTs() : undefined);
    cache = { key, exp: t + 15_000, ips };
    return [...ips];
  };
}

export const collectDeviceIps = createDeviceIpCollector();

export function createDevicePublicIpCollector(o: {
  platform?: string; interfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>; run?: (f: string, a: string[]) => string; now?: () => number;
} = {}): () => string[] {
  const { platform = os.platform(), interfaces = os.networkInterfaces, run = runCmd, now = Date.now } = o;
  let cache: { key: string; exp: number; ips: string[] } | undefined;
  return () => {
    const snap = interfaces(), key = JSON.stringify(snap), t = now();
    if (cache && cache.key === key && cache.exp > t) return [...cache.ips];
    const q = QUERIES[platform];
    let ips: string[];
    if (q) {
      try { ips = selectDevicePublicIps(q[2](run(q[0], q[1]))); }
      catch (e) {
        const { code = "", status, signal } = e instanceof Error ? (e as NodeJS.ErrnoException & { status?: number | null; signal?: string | null }) : {};
        if (!(e instanceof Error) || (!["ENOENT", "EACCES", "EPERM", "ETIMEDOUT", "ENOBUFS"].includes(code) && typeof status !== "number" && signal !== "SIGTERM")) throw e;
        ips = collectPublicIpsFromSnapshot(snap);
      }
    } else {
      ips = collectPublicIpsFromSnapshot(snap);
    }
    cache = { key, exp: t + 15_000, ips };
    return [...ips];
  };
}

const defaultPublicIpCollector = createDevicePublicIpCollector();

export function collectDevicePublicIps(ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string[] {
  return ifaces !== undefined ? collectPublicIpsFromSnapshot(ifaces) : defaultPublicIpCollector();
}
