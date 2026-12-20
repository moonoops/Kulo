// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";

export const MAX_BRIDGE_BODY_BYTES = 256 * 1024;
export const MAX_CONTROL_JSON_BYTES = 16 * 1024;
export const MAX_WS_FRAME_BYTES = 512 * 1024;
export const MAX_INFLIGHT_REQUESTS = 16;
export const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const TOKEN_TTL_MS = 24 * 60 * 60_000;
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const WS_CLOSE_REPLACED = 4001;
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;

export const BRIDGE_REGISTER_SECRET_HEADER = "x-kulo-bridge-register-secret";
export const BRIDGE_TUNNEL_TOKEN_HEADER = "x-kulo-tunnel-token";

export type BridgeRelayErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "invalid_request"
  | "payload_too_large"
  | "rate_limited"
  | "invalid_register_secret"
  | "invalid_challenge"
  | "invalid_signature"
  | "invalid_timestamp"
  | "invalid_token"
  | "token_expired"
  | "route_mismatch"
  | "forbidden_bridge_path"
  | "hub_offline"
  | "hub_timeout"
  | "tunnel_busy"
  | "bad_gateway"
  | "upgrade_required"
  | "internal_error";

export class BridgeRelayError extends E.EdgeHttpError<BridgeRelayErrorCode> {
  constructor(status: number, code: BridgeRelayErrorCode, retryAfterMs?: number) {
    super(status, code, retryAfterMs);
    this.name = "BridgeRelayError";
  }
}

export const isBridgeRelayError = (err: unknown): err is BridgeRelayError => err instanceof BridgeRelayError;

export interface TunnelChallengeRequest {
  hubId?: string;
}

export interface TunnelRegisterRequest {
  hubId: string;
  challenge: string;
  timestamp: number;
  publicKeySpki: string;
  signature: string;
  preferredRouteId?: string;
}

export interface TunnelHttpRequestFrame {
  type: "tunnel.req";
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64?: string;
}

export interface TunnelHttpResponseFrame {
  type: "tunnel.res";
  requestId: string;
  status: number;
  headers: Record<string, string>;
  bodyBase64?: string;
}

const ROUTE_ID_RE = /^r_[A-Za-z0-9_-]{16,64}$/;
const HUB_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const ACCOUNT_SEG = "(?:\\/a\\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})?";
const BRIDGE_OAUTH_OR_MCP_SUBPATH = `${ACCOUNT_SEG}\\/(?:mcp|\\.well-known\\/oauth-protected-resource(?:\\/mcp)?|\\.well-known\\/oauth-authorization-server|oauth\\/(?:register|authorize|token))`;
const ALLOWED_SUBPATH_RE = new RegExp(
  `^(?:${BRIDGE_OAUTH_OR_MCP_SUBPATH}|\\/webhook\\/[a-z0-9_-]{1,64}|\\/artifacts\\/[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{16,128})(?:\\?[^#]*)?$`,
);

export const isValidRouteId = (value: string): boolean => ROUTE_ID_RE.test(value);

export const validateChallengeRequest = E.validator(
  E.strictObject<TunnelChallengeRequest>({
    hubId: E.optional(E.textMatching(HUB_ID_RE)),
  }),
);

export const validateRegisterRequest = E.validator(
  E.strictObject<TunnelRegisterRequest>({
    hubId: E.textMatching(HUB_ID_RE),
    challenge: E.base64Url(16, 128),
    timestamp: E.integer(1),
    publicKeySpki: E.base64Url(32, 128),
    signature: E.base64Url(64, 64),
    preferredRouteId: E.optional(E.textMatching(ROUTE_ID_RE)),
  }),
);

const MAX_SUBPATH_LENGTH = 4096;
const AUTHORIZE_PATH_RE = /^(?:\/a\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})?\/oauth\/authorize$/;
const DANGEROUS_ACTIVE_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/javascript|application\/javascript)(?:\s*;|$)/i;

export function validateBridgeSubpath(subpath: string): boolean {
  if (subpath.length === 0 || subpath.length > MAX_SUBPATH_LENGTH || subpath.includes("#") || /[\x00-\x1f\x7f]/.test(subpath)) {
    return false;
  }
  const qIdx = subpath.indexOf("?");
  const pathPart = qIdx === -1 ? subpath : subpath.slice(0, qIdx);
  if (!pathPart.startsWith("/") || pathPart.includes("..") || pathPart.includes("//")) {
    return false;
  }
  const lowerPath = pathPart.toLowerCase();
  if (lowerPath.includes("%2e") || lowerPath.includes("%2f") || lowerPath.includes("%5c") || lowerPath.includes("\\")) {
    return false;
  }
  return ALLOWED_SUBPATH_RE.test(subpath);
}

const ROOT_WELL_KNOWN_RE = /^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server)\/b\/(r_[A-Za-z0-9_-]{16,64})(\/a\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})?(?:\/mcp)?$/;

/**
 * Parses `/b/<routeId>/<subpath>` and RFC 9728 / RFC 8414 root well-known discovery paths
 * (`/.well-known/oauth-protected-resource/b/<routeId>[/a/<account>][/mcp]`).
 */
export function parseBridgeForwardPath(
  pathname: string,
  search: string,
): { routeId: string; subpath: string } | null {
  const wk = ROOT_WELL_KNOWN_RE.exec(pathname);
  if (wk) {
    const [, kind, routeId, accountPrefix] = wk;
    if (!routeId || !isValidRouteId(routeId)) return null;
    const rawPath = `${accountPrefix ?? ""}/.well-known/${kind}`;
    const subpath = search ? `${rawPath}${search}` : rawPath;
    return { routeId, subpath };
  }
  if (!pathname.startsWith("/b/")) return null;
  const rest = pathname.slice(3);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const routeId = rest.slice(0, slash);
  if (!isValidRouteId(routeId)) return null;
  const rawPath = rest.slice(slash);
  const subpath = search ? `${rawPath}${search}` : rawPath;
  return { routeId, subpath };
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "cookie",
  "set-cookie",
  "x-real-ip",
  "true-client-ip",
  "forwarded",
  "x-kulo-bridge-meta",
  BRIDGE_TUNNEL_TOKEN_HEADER,
  BRIDGE_REGISTER_SECRET_HEADER,
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "alt-svc",
  "clear-site-data",
  "public-key-pins",
  "nel",
  "report-to",
  "access-control-allow-credentials",
  "strict-transport-security",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "referrer-policy",
  "x-content-type-options",
  "cache-control",
]);

export const EDGE_HSTS_HEADER = "max-age=31536000; includeSubDomains";
export const EDGE_API_CSP_HEADER = "default-src 'none'; sandbox; frame-ancestors 'none'";
export const EDGE_CONTROL_CSP_HEADER = "default-src 'none'; frame-ancestors 'none'";
export const EDGE_AUTHORIZE_CSP_HEADER = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'";

function isSafeRedirectLocation(location: string, routeId?: string): boolean {
  const trimmed = location.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("..") || trimmed.includes("\\")) return false;
    return Boolean(routeId && trimmed.startsWith(`/b/${routeId}/`));
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")) {
    return true;
  }
  return false;
}

export function sanitizeForwardHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (count >= 48 || HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith("cf-") || lower.startsWith("x-forwarded-")) {
      return;
    }
    if (value.length <= 8_192) {
      out[lower] = value;
      count += 1;
    }
  });
  return out;
}

export function sanitizeResponseHeaders(
  headers: Record<string, string>,
  opts: { subpath?: string; routeId?: string } = {},
): Headers {
  const out = new Headers();
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (count >= 48 || typeof value !== "string") continue;
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || /[\r\n]/.test(value) || !/^[a-z0-9-]+$/.test(lower)) continue;
    if (lower === "location" && !isSafeRedirectLocation(value, opts.routeId)) continue;
    out.set(lower, value.slice(0, 8_192));
    count += 1;
  }
  const rawPath = opts.subpath ? (opts.subpath.includes("?") ? opts.subpath.slice(0, opts.subpath.indexOf("?")) : opts.subpath) : "";
  const isAuthorize = AUTHORIZE_PATH_RE.test(rawPath);
  const isArtifact = rawPath.startsWith("/artifacts/");

  if (isArtifact) {
    const disp = out.get("content-disposition");
    if (!disp || !/^attachment(?:\s*;|$)/i.test(disp.trim())) {
      out.set("content-disposition", "attachment");
    }
  }
  if (!isAuthorize) {
    const ct = out.get("content-type");
    if (ct && DANGEROUS_ACTIVE_MIME_RE.test(ct.trim())) {
      out.set("content-type", "application/octet-stream");
    }
  }

  out.set("cache-control", "no-store");
  out.set("strict-transport-security", EDGE_HSTS_HEADER);
  out.set("x-content-type-options", "nosniff");
  out.set("x-frame-options", "DENY");
  out.set("referrer-policy", "no-referrer");
  out.set("content-security-policy", isAuthorize ? EDGE_AUTHORIZE_CSP_HEADER : EDGE_API_CSP_HEADER);
  return out;
}

export function parseTunnelResponseFrame(raw: unknown): TunnelHttpResponseFrame | null {
  if (!E.isRecord(raw) || raw.type !== "tunnel.res") return null;
  if (typeof raw.requestId !== "string" || !raw.requestId || raw.requestId.length > 128) return null;
  if (typeof raw.status !== "number" || !Number.isInteger(raw.status) || raw.status < 100 || raw.status > 599) return null;
  if (!E.isRecord(raw.headers)) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.headers)) {
    if (typeof v === "string") headers[k] = v;
  }
  if (raw.bodyBase64 !== undefined && typeof raw.bodyBase64 !== "string") return null;
  return {
    type: "tunnel.res",
    requestId: raw.requestId,
    status: raw.status,
    headers,
    ...(raw.bodyBase64 !== undefined ? { bodyBase64: raw.bodyBase64 } : {}),
  };
}
