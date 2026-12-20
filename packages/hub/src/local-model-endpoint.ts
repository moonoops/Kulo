import dns from "node:dns/promises";
import net from "node:net";
import { isAllowedPrivateModelIp, isIpLiteralHost, isPrivateLocalModelEndpoint, unwrapIpv4MappedIpv6 } from "@kulo/protocol";
import { isLoopbackHost } from "./net-policy.js";

export {
  isAllowedPrivateModelIp, isIpLiteralHost, isPrivateLocalModelEndpoint,
  KEYLESS_LOCAL_MODEL_APIS, supportsKeylessLocalModel, unwrapIpv4MappedIpv6,
} from "@kulo/protocol";

export const LOCAL_KEYLESS_SYNTHETIC_API_KEY = "kulo-local-no-auth";
// LAN endpoints still leave the device even when treated as local/private endpoints.
export const isOnDeviceModelEndpoint = (rawUrl?: string): boolean =>
  Boolean(rawUrl && isPrivateLocalModelEndpoint(rawUrl) && isLoopbackHost(new URL(rawUrl).hostname));
export function isLoopbackBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  if (isPrivateLocalModelEndpoint(baseUrl)) return true;
  try { return new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "") === "0.0.0.0"; } catch { return false; }
}
export type LocalModelDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultLookup: LocalModelDnsLookup = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map(({ address }) => ({ address }));

export async function assertResolvedLocalModelEndpoint(rawUrl: string, lookup: LocalModelDnsLookup = defaultLookup): Promise<void> {
  if (!isPrivateLocalModelEndpoint(rawUrl)) throw new Error("免密本地模型仅支持本机或私有局域网 HTTP/HTTPS 地址。");
  const bare = unwrapIpv4MappedIpv6(new URL(rawUrl).hostname);
  if (net.isIP(bare) || isIpLiteralHost(bare)) {
    if (!isAllowedPrivateModelIp(bare)) throw new Error("目标 IP 不属于允许的本机或私有局域网地址范围。");
    return;
  }
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(bare);
  } catch {
    throw new Error(`无法解析本地模型主机名「${bare}」，请确认局域网地址或直接使用 IP。`);
  }
  if (!resolved.length || resolved.some((i) => !isAllowedPrivateModelIp(i.address))) {
    throw new Error(`主机名「${bare}」解析结果包含非私有局域网或受保护地址，已拒绝免密访问。`);
  }
}
