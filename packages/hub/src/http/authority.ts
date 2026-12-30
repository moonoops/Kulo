import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
import { TLSSocket } from "node:tls";

export const UNTRUSTED_PROXY_HEADERS = [
  "forwarded", "x-forwarded-for", "x-real-ip", "x-forwarded-host", "x-forwarded-proto",
] as const;
const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const HOST_RE = /^(\[[a-f\d:.]+\]|[\p{L}\p{M}\p{N}.-]+)(?::\d{1,5})?$/iu;

export interface HubAuthorityDevices {
  readonly enabled: boolean; readonly localNodeId: string;
  authenticateClient(token: string | undefined): string | undefined;
  isLocalPrincipal(id: string): boolean; isActivePairedPrincipal(id: string): boolean;
  mobileIdentity?(id: string): { platform?: string } | undefined;
  isMobilePrincipal(id: string): boolean; isSshPrincipal(id: string): boolean;
}
export interface HubRequestAuthority {
  readonly principalId: string | undefined; readonly authSource: "bearer" | "query" | undefined;
  readonly isDirectLoopback: boolean; readonly isSameOrigin: boolean; readonly isHubLocalDisplay: boolean;
  readonly isTrustedPairedPeer: boolean; readonly hasOwnerHubControl: boolean; readonly hasSecureOwnerTransport: boolean;
  readonly mobilePlatform?: string; readonly isMobilePrincipal: boolean; readonly isVerifiedMobileConnector: boolean; readonly isTrustedMobilePeer: boolean;
  readonly canManageDevices: boolean; readonly isSshPrincipal: boolean;
  readonly canManageStandby: boolean; readonly canManagePublicAccess: boolean;
}

export const bearerToken = (req: IncomingMessage): string | undefined =>
  /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
export function matchSecret(token: string | undefined, expected: string): boolean {
  if (!token || token.length > 8192) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export const hasProxyForwardingHeaders = (req: IncomingMessage, via = false): boolean =>
  UNTRUSTED_PROXY_HEADERS.some((h) => req.headers[h] !== undefined && !(via && h === "x-forwarded-proto"));
export const isLoopbackSocketAddress = (addr: string | undefined): boolean =>
  addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
export const isDirectLocalHttpRequest = (req: IncomingMessage): boolean =>
  !hasProxyForwardingHeaders(req) && req.headers["sec-fetch-site"] !== "cross-site" && isLoopbackSocketAddress(req.socket.remoteAddress);
export const isSameOriginHttpRequest = (req: IncomingMessage, origin: (r: IncomingMessage) => string): boolean =>
  req.headers["sec-fetch-site"] !== "cross-site" && (!req.headers.origin || req.headers.origin === origin(req));
export const isDesktopOwnerAuth = (a: HubRequestAuthority, url: URL): boolean =>
  a.hasOwnerHubControl && !a.isSshPrincipal && !a.isMobilePrincipal && a.authSource === "bearer" && !url.searchParams.has("token");
export const hasPersonalAccess = (a: HubRequestAuthority): boolean =>
  !a.isSshPrincipal && (a.hasOwnerHubControl || a.isTrustedMobilePeer === true);

function connectorHttpsOrigin(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string" || value.length > 260) return;
  const host = HOST_RE.exec(value)?.[1];
  const url = host ? URL.parse(`https://${value}`) : null;
  if (!host || !url || url.port === "0") return;
  if (!host.startsWith("[")) {
    if (url.hostname.includes("..")) return;
    const name = url.hostname.replace(/\.+$/u, "");
    if (!name || name.length > 253 || !name.split(".").every((l) => DNS_LABEL_RE.test(l)) || (isIPv4(name) && host !== name)) return;
  }
  return url.origin;
}
export function resolveHttpRequestOrigin(req: IncomingMessage, via: boolean, fallbackHost = "localhost"): string {
  const external = via ? connectorHttpsOrigin(req.headers["x-kulo-external-host"]) : undefined;
  if (external) return external;
  const secure = (req.socket as { encrypted?: boolean }).encrypted === true || (via && req.headers["x-forwarded-proto"] === "https");
  return `${secure ? "https" : "http"}://${req.headers.host ?? fallbackHost}`;
}
export function authenticateHttpPrincipal(
  req: IncomingMessage, parsedUrl: URL, hubAdminToken: string,
  devices: Pick<HubAuthorityDevices, "localNodeId" | "authenticateClient">,
  { viaMobileConnector: via }: { viaMobileConnector?: boolean } = {},
): { principalId: string | undefined; authSource: "bearer" | "query" | undefined } {
  const bearer = bearerToken(req);
  const query = via ? undefined : (parsedUrl.searchParams.get("token") ?? undefined);
  if (matchSecret(bearer, hubAdminToken)) return via ? { principalId: undefined, authSource: undefined } : { principalId: devices.localNodeId, authSource: "bearer" };
  if (matchSecret(query, hubAdminToken)) return { principalId: devices.localNodeId, authSource: "query" };
  for (const [tok, authSource] of [[bearer, "bearer"], [query, "query"]] as const) {
    const principalId = tok ? devices.authenticateClient(tok) : undefined;
    if (principalId) return { principalId, authSource };
  }
  return { principalId: undefined, authSource: undefined };
}
export function resolveHubRequestAuthority(input: {
  req: IncomingMessage; parsedUrl: URL; hubAdminToken: string; devices: HubAuthorityDevices;
  requestOrigin: (req: IncomingMessage) => string; isMobileConnector?: boolean;
}): HubRequestAuthority {
  const { req, parsedUrl, hubAdminToken, devices, requestOrigin, isMobileConnector: via } = input;
  const { principalId, authSource } = authenticateHttpPrincipal(req, parsedUrl, hubAdminToken, devices, { viaMobileConnector: via });
  const hasProxy = hasProxyForwardingHeaders(req, via);
  const isDirect = !via && !hasProxy;
  const isLoopback = isLoopbackSocketAddress(req.socket.remoteAddress);
  const isVerifiedMobileConnector = via === true && !hasProxy && isLoopback;
  const isSameOrigin = isSameOriginHttpRequest(req, requestOrigin);
  const isDirectLoopback = isDirect && isSameOrigin && isLoopback;
  const credOk = authSource === "bearer" || (!MUTATIONS.has((req.method ?? "GET").toUpperCase()) && authSource === "query");
  const isLocal = principalId !== undefined && devices.isLocalPrincipal(principalId);
  const isRemote = principalId !== undefined && !isLocal;
  const isActivePaired = isRemote && devices.enabled && devices.isActivePairedPrincipal(principalId);
  const isMobilePrincipal = isRemote && devices.isMobilePrincipal(principalId);
  const isSshPrincipal = principalId !== undefined && devices.isSshPrincipal(principalId);
  const isHubLocalDisplay = isDirectLoopback && isLocal && !isSshPrincipal && credOk;
  const isTrustedPairedPeer = (isDirect || isVerifiedMobileConnector) && isSameOrigin && isActivePaired && !isMobilePrincipal && !isSshPrincipal && credOk;
  const hasOwnerHubControl = (isDirect && isSameOrigin && isLocal && !isSshPrincipal && credOk) || isTrustedPairedPeer;
  const isDirectTls = isDirect && req.socket instanceof TLSSocket && req.socket.encrypted === true;
  const hasSecureOwnerTransport = hasOwnerHubControl && isSameOrigin && !isSshPrincipal && !isMobilePrincipal &&
    authSource === "bearer" && !parsedUrl.searchParams.has("token") &&
    (isDirectLoopback || isDirectTls || (isTrustedPairedPeer && isVerifiedMobileConnector));
  const isTrustedMobilePeer = isVerifiedMobileConnector && isSameOrigin && isActivePaired && isMobilePrincipal && credOk;
  return {
    principalId, authSource, isDirectLoopback, isSameOrigin, isHubLocalDisplay, isTrustedPairedPeer,
    mobilePlatform: isMobilePrincipal ? devices.mobileIdentity?.(principalId)?.platform : undefined,
    hasOwnerHubControl, hasSecureOwnerTransport, isMobilePrincipal, isVerifiedMobileConnector, isTrustedMobilePeer,
    canManageDevices: hasOwnerHubControl || isTrustedMobilePeer, isSshPrincipal,
    canManageStandby: hasOwnerHubControl && !isSshPrincipal,
    canManagePublicAccess: hasOwnerHubControl && !isMobilePrincipal && !isSshPrincipal,
  };
}
