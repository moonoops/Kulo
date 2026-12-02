import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { TLSSocket } from "node:tls";

/** Forwarding headers rule out direct HTTP. The verified TLS connector may forward the protocol for trusted peers. */
export const UNTRUSTED_PROXY_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-real-ip",
  "x-forwarded-host",
  "x-forwarded-proto",
] as const;

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface HubAuthorityDevices {
  readonly enabled: boolean;
  readonly localNodeId: string;
  authenticateClient(token: string | undefined): string | undefined;
  isLocalPrincipal(id: string): boolean;
  isActivePairedPrincipal(id: string): boolean;
  isMobilePrincipal(id: string): boolean;
  isSshPrincipal(id: string): boolean;
}

export interface HubRequestAuthority {
  /** Authenticated principal ID (Hub `localNodeId` or active paired peer device ID). */
  readonly principalId: string | undefined;
  /** Whether authentication came from `Authorization: Bearer` vs URL `?token=`. */
  readonly authSource: "bearer" | "query" | undefined;
  /** Direct loopback connection with no reverse-proxy headers and no cross-site signal. */
  readonly isDirectLoopback: boolean;
  /** Request passed browser same-origin / non-cross-site verification. */
  readonly isSameOrigin: boolean;
  /** Physical local Hub display/process loopback (Hub admin token on direct loopback). */
  readonly isHubLocalDisplay: boolean;
  /** Active paired non-mobile peer authenticated directly or through the verified TLS connector, same-origin. */
  readonly isTrustedPairedPeer: boolean;
  /** Direct Hub owner or trusted non-mobile paired peer. Mutations require Bearer authentication. */
  readonly hasOwnerHubControl: boolean;
  /** Owner Bearer over direct loopback, native TLS, or a paired computer's verified TLS connector. */
  readonly hasSecureOwnerTransport: boolean;
  /** Authenticated principal is a paired mobile device. */
  readonly isMobilePrincipal: boolean;
  /** Request arrived directly over the verified loopback mobile TLS connector without extra proxy headers. */
  readonly isVerifiedMobileConnector: boolean;
  /** Active paired mobile principal authenticated by Bearer over the same-origin, verified loopback TLS connector. */
  readonly isTrustedMobilePeer: boolean;
  /** Device management and mobile-delegated Hub controls (owner Hub control OR verified mobile peer). */
  readonly canManageDevices: boolean;
  /** Authenticated principal is a headless SSH-managed device. */
  readonly isSshPrincipal: boolean;
  /** Warm-standby cluster topology management (excludes headless SSH and mobile principals). */
  readonly canManageStandby: boolean;
  /** Public access configuration and relay management by the Hub owner or a paired computer. */
  readonly canManagePublicAccess: boolean;
}

export function hasProxyForwardingHeaders(req: IncomingMessage, viaMobileConnector = false): boolean {
  return UNTRUSTED_PROXY_HEADERS.some(
    (header) => req.headers[header] !== undefined && !(viaMobileConnector && header === "x-forwarded-proto"),
  );
}

function connectorHttpsOrigin(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string" || value.length > 260) return;
  const host = /^(\[[a-f\d:.]+\]|[\p{L}\p{M}\p{N}.-]+)(?::\d{1,5})?$/iu.exec(value)?.[1];
  if (!host) return;
  const url = URL.parse(`https://${value}`);
  if (!url || url.port === "0") return;
  if (!host.startsWith("[")) {
    const name = url.hostname.replace(/\.$/u, "");
    const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
    if (name.length > 253 || !name.split(".").every((label) => dnsLabel.test(label))) return;
    // WHATWG URLs also interpret abbreviated and octal IPv4 spellings as addresses.
    if (isIPv4(name) && host !== name) return;
  }
  return url.origin;
}

export function resolveHttpRequestOrigin(req: IncomingMessage, viaMobileConnector: boolean, fallbackHost = "localhost"): string {
  if (viaMobileConnector) {
    const externalOrigin = connectorHttpsOrigin(req.headers["x-kulo-external-host"]);
    if (externalOrigin) return externalOrigin;
  }
  const secure = (req.socket as { encrypted?: boolean }).encrypted === true ||
    (viaMobileConnector && req.headers["x-forwarded-proto"] === "https");
  return `${secure ? "https" : "http"}://${req.headers.host ?? fallbackHost}`;
}

export function isLoopbackSocketAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function isDirectLocalHttpRequest(req: IncomingMessage): boolean {
  return (
    !hasProxyForwardingHeaders(req) &&
    req.headers["sec-fetch-site"] !== "cross-site" &&
    isLoopbackSocketAddress(req.socket.remoteAddress)
  );
}

export function isSameOriginHttpRequest(
  req: IncomingMessage,
  requestOrigin: (req: IncomingMessage) => string,
): boolean {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  if (req.headers.origin && req.headers.origin !== requestOrigin(req)) return false;
  return true;
}

function matchHubAdminToken(token: string | undefined, expectedToken: string): boolean {
  if (!token || token.length > 8192) return false;
  const supplied = Buffer.from(token);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function authenticateHttpPrincipal(
  req: IncomingMessage,
  parsedUrl: URL,
  hubAdminToken: string,
  devices: Pick<HubAuthorityDevices, "localNodeId" | "authenticateClient">,
  options: { viaMobileConnector?: boolean } = {},
): { principalId: string | undefined; authSource: "bearer" | "query" | undefined } {
  const headerToken = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const queryToken = options.viaMobileConnector ? undefined : parsedUrl.searchParams.get("token") ?? undefined;
  if (matchHubAdminToken(headerToken, hubAdminToken)) {
    if (options.viaMobileConnector) return { principalId: undefined, authSource: undefined };
    return { principalId: devices.localNodeId, authSource: "bearer" };
  }
  if (matchHubAdminToken(queryToken, hubAdminToken)) {
    return { principalId: devices.localNodeId, authSource: "query" };
  }
  const bearerPeer = headerToken && devices.authenticateClient(headerToken);
  if (bearerPeer) return { principalId: bearerPeer, authSource: "bearer" };
  const queryPeer = queryToken && devices.authenticateClient(queryToken);
  if (queryPeer) return { principalId: queryPeer, authSource: "query" };
  return { principalId: undefined, authSource: undefined };
}

export function resolveHubRequestAuthority(input: {
  req: IncomingMessage;
  parsedUrl: URL;
  hubAdminToken: string;
  devices: HubAuthorityDevices;
  requestOrigin: (req: IncomingMessage) => string;
  isMobileConnector?: boolean;
}): HubRequestAuthority {
  const { req, parsedUrl, hubAdminToken, devices, requestOrigin, isMobileConnector } = input;
  const { principalId, authSource } = authenticateHttpPrincipal(req, parsedUrl, hubAdminToken, devices, {
    viaMobileConnector: isMobileConnector,
  });
  const hasUntrustedProxyHeaders = hasProxyForwardingHeaders(req, isMobileConnector);
  const isDirect = !isMobileConnector && !hasUntrustedProxyHeaders;
  const isVerifiedMobileConnector =
    isMobileConnector === true &&
    !hasUntrustedProxyHeaders &&
    isLoopbackSocketAddress(req.socket.remoteAddress);
  const isSameOrigin = isSameOriginHttpRequest(req, requestOrigin);
  const isDirectLoopback = isDirect && isSameOrigin && isLoopbackSocketAddress(req.socket.remoteAddress);
  const isDirectNativeTls = isDirect && req.socket instanceof TLSSocket && req.socket.encrypted === true;
  const isMutation = MUTATION_METHODS.has((req.method ?? "GET").toUpperCase());
  const credentialOkForControl = authSource === "bearer" || (!isMutation && authSource === "query");
  const isLocal = principalId !== undefined && devices.isLocalPrincipal(principalId);
  const isActivePaired =
    principalId !== undefined && !isLocal && devices.enabled && devices.isActivePairedPrincipal(principalId);
  const isMobilePrincipal = principalId !== undefined && !isLocal && devices.isMobilePrincipal(principalId);
  const isSshPrincipal = principalId !== undefined && !isLocal && devices.isSshPrincipal(principalId);
  const isHubLocalDisplay = isDirectLoopback && isLocal && credentialOkForControl;
  const isTrustedHubOwner = isDirect && isSameOrigin && isLocal && credentialOkForControl;
  const isTrustedPairedPeer =
    (isDirect || isVerifiedMobileConnector) && isSameOrigin && isActivePaired && !isMobilePrincipal && credentialOkForControl;
  const hasOwnerHubControl = isTrustedHubOwner || isTrustedPairedPeer;
  const hasSecureOwnerTransport = hasOwnerHubControl && isSameOrigin && !isSshPrincipal && !isMobilePrincipal &&
    authSource === "bearer" && !parsedUrl.searchParams.has("token") &&
    (isDirectLoopback || isDirectNativeTls || (isTrustedPairedPeer && isVerifiedMobileConnector));
  const isTrustedMobilePeer =
    isVerifiedMobileConnector && isSameOrigin && isActivePaired && isMobilePrincipal && credentialOkForControl;
  const canManageDevices = hasOwnerHubControl || isTrustedMobilePeer;
  const canManageStandby = hasOwnerHubControl && !isSshPrincipal;
  const canManagePublicAccess = hasOwnerHubControl && !isMobilePrincipal && !isSshPrincipal;
  return {
    principalId,
    authSource,
    isDirectLoopback,
    isSameOrigin,
    isHubLocalDisplay,
    isTrustedPairedPeer,
    hasOwnerHubControl,
    hasSecureOwnerTransport,
    isMobilePrincipal,
    isVerifiedMobileConnector,
    isTrustedMobilePeer,
    canManageDevices,
    isSshPrincipal,
    canManageStandby,
    canManagePublicAccess,
  };
}
