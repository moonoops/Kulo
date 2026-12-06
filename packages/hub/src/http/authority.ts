import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { TLSSocket } from "node:tls";

export const UNTRUSTED_PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip", "x-forwarded-host", "x-forwarded-proto"] as const;
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export interface HubAuthorityDevices {
  readonly enabled: boolean; readonly localNodeId: string;
  authenticateClient(token: string | undefined): string | undefined;
  isLocalPrincipal(id: string): boolean; isActivePairedPrincipal(id: string): boolean;
  isMobilePrincipal(id: string): boolean; isSshPrincipal(id: string): boolean;
}
export interface HubRequestAuthority {
  readonly principalId: string | undefined; readonly authSource: "bearer" | "query" | undefined;
  readonly isDirectLoopback: boolean; readonly isSameOrigin: boolean; readonly isHubLocalDisplay: boolean;
  readonly isTrustedPairedPeer: boolean; readonly hasOwnerHubControl: boolean; readonly hasSecureOwnerTransport: boolean;
  readonly isMobilePrincipal: boolean; readonly isVerifiedMobileConnector: boolean; readonly isTrustedMobilePeer: boolean;
  readonly canManageDevices: boolean; readonly isSshPrincipal: boolean;
  readonly canManageStandby: boolean; readonly canManagePublicAccess: boolean;
}

export const hasProxyForwardingHeaders = (req: IncomingMessage, viaMobileConnector = false): boolean =>
  UNTRUSTED_PROXY_HEADERS.some((h) => req.headers[h] !== undefined && !(viaMobileConnector && h === "x-forwarded-proto"));

function connectorHttpsOrigin(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string" || value.length > 260) return;
  const host = /^(\[[a-f\d:.]+\]|[\p{L}\p{M}\p{N}.-]+)(?::\d{1,5})?$/iu.exec(value)?.[1];
  const url = host ? URL.parse(`https://${value}`) : null;
  if (!host || !url || url.port === "0") return;
  if (!host.startsWith("[")) {
    const name = url.hostname.replace(/\.$/u, "");
    if (name.length > 253 || !name.split(".").every((label) => DNS_LABEL_RE.test(label))) return;
    if (isIPv4(name) && host !== name) return;
  }
  return url.origin;
}

export function resolveHttpRequestOrigin(req: IncomingMessage, viaMobileConnector: boolean, fallbackHost = "localhost"): string {
  const external = viaMobileConnector ? connectorHttpsOrigin(req.headers["x-kulo-external-host"]) : undefined;
  if (external) return external;
  const secure = (req.socket as { encrypted?: boolean }).encrypted === true || (viaMobileConnector && req.headers["x-forwarded-proto"] === "https");
  return `${secure ? "https" : "http"}://${req.headers.host ?? fallbackHost}`;
}

export const isLoopbackSocketAddress = (address: string | undefined): boolean =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
export const isDirectLocalHttpRequest = (req: IncomingMessage): boolean =>
  !hasProxyForwardingHeaders(req) && req.headers["sec-fetch-site"] !== "cross-site" && isLoopbackSocketAddress(req.socket.remoteAddress);
export const isSameOriginHttpRequest = (req: IncomingMessage, requestOrigin: (req: IncomingMessage) => string): boolean =>
  req.headers["sec-fetch-site"] !== "cross-site" && (!req.headers.origin || req.headers.origin === requestOrigin(req));

function matchAdminToken(token: string | undefined, expectedToken: string): boolean {
  if (!token || token.length > 8192) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function authenticateHttpPrincipal(
  req: IncomingMessage,
  parsedUrl: URL,
  hubAdminToken: string,
  devices: Pick<HubAuthorityDevices, "localNodeId" | "authenticateClient">,
  options: { viaMobileConnector?: boolean } = {},
) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const query = options.viaMobileConnector ? undefined : parsedUrl.searchParams.get("token") ?? undefined;
  const none = { principalId: undefined as string | undefined, authSource: undefined as "bearer" | "query" | undefined };
  if (matchAdminToken(bearer, hubAdminToken)) return options.viaMobileConnector ? none : { principalId: devices.localNodeId, authSource: "bearer" as const };
  if (matchAdminToken(query, hubAdminToken)) return { principalId: devices.localNodeId, authSource: "query" as const };
  const bearerPeer = bearer && devices.authenticateClient(bearer);
  if (bearerPeer) return { principalId: bearerPeer, authSource: "bearer" as const };
  const queryPeer = query && devices.authenticateClient(query);
  return queryPeer ? { principalId: queryPeer, authSource: "query" as const } : none;
}

export function resolveHubRequestAuthority(input: {
  req: IncomingMessage; parsedUrl: URL; hubAdminToken: string; devices: HubAuthorityDevices;
  requestOrigin: (req: IncomingMessage) => string; isMobileConnector?: boolean;
}): HubRequestAuthority {
  const { req, parsedUrl, hubAdminToken, devices, requestOrigin, isMobileConnector } = input;
  const { principalId, authSource } = authenticateHttpPrincipal(req, parsedUrl, hubAdminToken, devices, { viaMobileConnector: isMobileConnector });
  const hasProxy = hasProxyForwardingHeaders(req, isMobileConnector);
  const isDirect = !isMobileConnector && !hasProxy;
  const isLoopback = isLoopbackSocketAddress(req.socket.remoteAddress);
  const isVerifiedMobileConnector = isMobileConnector === true && !hasProxy && isLoopback;
  const isSameOrigin = isSameOriginHttpRequest(req, requestOrigin);
  const isDirectLoopback = isDirect && isSameOrigin && isLoopback;
  const isDirectTls = isDirect && req.socket instanceof TLSSocket && req.socket.encrypted === true;
  const credOk = authSource === "bearer" || (!MUTATION_METHODS.has((req.method ?? "GET").toUpperCase()) && authSource === "query");
  const isLocal = principalId !== undefined && devices.isLocalPrincipal(principalId);
  const isActivePaired = principalId !== undefined && !isLocal && devices.enabled && devices.isActivePairedPrincipal(principalId);
  const isMobilePrincipal = principalId !== undefined && !isLocal && devices.isMobilePrincipal(principalId);
  const isSshPrincipal = principalId !== undefined && !isLocal && devices.isSshPrincipal(principalId);
  const isHubLocalDisplay = isDirectLoopback && isLocal && credOk;
  const isTrustedPairedPeer = (isDirect || isVerifiedMobileConnector) && isSameOrigin && isActivePaired && !isMobilePrincipal && credOk;
  const hasOwnerHubControl = (isDirect && isSameOrigin && isLocal && credOk) || isTrustedPairedPeer;
  const hasSecureOwnerTransport = hasOwnerHubControl && isSameOrigin && !isSshPrincipal && !isMobilePrincipal &&
    authSource === "bearer" && !parsedUrl.searchParams.has("token") &&
    (isDirectLoopback || isDirectTls || (isTrustedPairedPeer && isVerifiedMobileConnector));
  const isTrustedMobilePeer = isVerifiedMobileConnector && isSameOrigin && isActivePaired && isMobilePrincipal && credOk;
  return {
    principalId, authSource, isDirectLoopback, isSameOrigin, isHubLocalDisplay, isTrustedPairedPeer,
    hasOwnerHubControl, hasSecureOwnerTransport, isMobilePrincipal, isVerifiedMobileConnector, isTrustedMobilePeer,
    canManageDevices: hasOwnerHubControl || isTrustedMobilePeer, isSshPrincipal,
    canManageStandby: hasOwnerHubControl && !isSshPrincipal,
    canManagePublicAccess: hasOwnerHubControl && !isMobilePrincipal && !isSshPrincipal,
  };
}
