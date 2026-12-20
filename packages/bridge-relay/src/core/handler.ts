// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import { tunnelTokenSealer, verifyHubRegistrationSignature } from "./crypto.js";
import {
  BRIDGE_REGISTER_SECRET_HEADER,
  BRIDGE_TUNNEL_TOKEN_HEADER,
  BridgeRelayError,
  type BridgeRelayErrorCode,
  CHALLENGE_TTL_MS,
  DEFAULT_FORWARD_TIMEOUT_MS,
  EDGE_CONTROL_CSP_HEADER,
  EDGE_HSTS_HEADER,
  isBridgeRelayError,
  isValidRouteId,
  MAX_BRIDGE_BODY_BYTES,
  MAX_CLOCK_SKEW_MS,
  MAX_CONTROL_JSON_BYTES,
  parseBridgeForwardPath,
  sanitizeForwardHeaders,
  sanitizeResponseHeaders,
  TOKEN_TTL_MS,
  type TunnelRegisterRequest,
  validateBridgeSubpath,
  validateChallengeRequest,
  validateRegisterRequest,
} from "./schema.js";
import type { BridgeForwardRequest, BridgeForwardResponse } from "./tunnel-engine.js";

export type BridgeAuthStateStore = Pick<
  E.BaseAttestStateStore,
  "issueChallenge" | "consumeChallenge" | "checkRateLimit"
>;

export class InMemoryBridgeAuthStore extends E.BaseInMemoryAttestStore implements BridgeAuthStateStore {}

export interface BridgeTunnelBroker {
  forwardHttp(routeId: string, req: BridgeForwardRequest): Promise<BridgeForwardResponse>;
  upgradeWebSocket?(request: Request, meta: { routeId: string; hubId: string }): Promise<Response>;
}

export interface BridgeRelayEnvironment {
  BRIDGE_SEAL_KEYS?: string;
  BRIDGE_ACTIVE_SEAL_KID?: string;
  BRIDGE_REGISTER_SECRET?: string;
  BRIDGE_FORWARD_TIMEOUT_MS?: string;
}

export interface ParsedBridgeRelaySettings {
  readonly sealKeysRaw: string;
  readonly activeSealKid?: string;
  readonly registerSecret?: string;
  readonly forwardTimeoutMs: number;
  readonly fingerprint: string;
}

export async function parseBridgeRelaySettings(env: BridgeRelayEnvironment): Promise<ParsedBridgeRelaySettings> {
  const sealKeysRaw = env.BRIDGE_SEAL_KEYS?.trim();
  if (!sealKeysRaw) throw new TypeError("missing_bridge_seal_keys");
  const activeSealKid = env.BRIDGE_ACTIVE_SEAL_KID?.trim() || undefined;
  const registerSecret = env.BRIDGE_REGISTER_SECRET?.trim() || undefined;
  let forwardTimeoutMs = DEFAULT_FORWARD_TIMEOUT_MS;
  if (env.BRIDGE_FORWARD_TIMEOUT_MS !== undefined && env.BRIDGE_FORWARD_TIMEOUT_MS.trim() !== "") {
    const parsed = Number(env.BRIDGE_FORWARD_TIMEOUT_MS.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1_000 || parsed > 120_000) {
      throw new TypeError("invalid_bridge_forward_timeout");
    }
    forwardTimeoutMs = parsed;
  }
  const sealDigest = E.hexEncode(await E.sha256(E.utf8Encode(sealKeysRaw)));
  const secretDigest = registerSecret ? E.hexEncode(await E.sha256(E.utf8Encode(registerSecret))) : "";
  return {
    sealKeysRaw,
    activeSealKid,
    registerSecret,
    forwardTimeoutMs,
    fingerprint: `${sealDigest}:${activeSealKid ?? ""}:${secretDigest}:${forwardTimeoutMs}`,
  };
}

export type BridgeRateBucket = "challenge" | "register" | "ws" | "forward";

export interface BridgeRelayHandlerDeps {
  sealKeys: E.SealKeyRing;
  authStore: BridgeAuthStateStore;
  tunnelBroker: BridgeTunnelBroker;
  registerSecret?: string;
  now?: () => number;
  rateLimits?: Partial<Record<BridgeRateBucket, number>>;
  log?: (event: { event: string; status: number; code?: string }) => void;
}

export interface BridgeRelayRequestContext {
  clientKey?: string;
}

export interface BridgeRelayHandlerBundle {
  fetch(request: Request, ctx?: BridgeRelayRequestContext): Promise<Response>;
  authenticateWebSocketUpgrade(request: Request, ctx?: BridgeRelayRequestContext): Promise<{ routeId: string; hubId: string }>;
}

const DEFAULT_RATE_LIMITS: Record<BridgeRateBucket, number> = {
  challenge: 60,
  register: 30,
  ws: 60,
  forward: 120,
};

const ALLOWED_FORWARD_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"]);

function secureJsonResponse(body: object, status = 200, retryAfterMs?: number): Response {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "strict-transport-security": EDGE_HSTS_HEADER,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": EDGE_CONTROL_CSP_HEADER,
  };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  return Response.json(body, { status, headers });
}

function extractTunnelToken(request: Request): string | undefined {
  const explicit = request.headers.get(BRIDGE_TUNNEL_TOKEN_HEADER)?.trim();
  if (explicit) return explicit;
  const auth = request.headers.get("authorization")?.trim();
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return undefined;
}

export function createBridgeRelayHandler(deps: BridgeRelayHandlerDeps): BridgeRelayHandlerBundle {
  const now = deps.now ?? Date.now;
  const limits: Record<BridgeRateBucket, number> = { ...DEFAULT_RATE_LIMITS, ...deps.rateLimits };
  const secretHashPromise = deps.registerSecret
    ? E.sha256(E.utf8Encode(deps.registerSecret))
    : undefined;

  const checkLimit = async (bucket: BridgeRateBucket, subject: string): Promise<void> => {
    const res = await deps.authStore.checkRateLimit(`bridge:${bucket}:${subject}`, limits[bucket], 60_000, now());
    if (!res.allowed) throw new BridgeRelayError(429, "rate_limited", res.retryAfterMs);
  };

  const authenticateWebSocketUpgrade = async (
    request: Request,
    ctx: BridgeRelayRequestContext = {},
  ): Promise<{ routeId: string; hubId: string }> => {
    if (request.method !== "GET") throw new BridgeRelayError(405, "method_not_allowed");
    const url = new URL(request.url);
    if (url.pathname !== "/v1/tunnels/ws") throw new BridgeRelayError(404, "not_found");
    await checkLimit("ws", await E.hashClientScope(ctx.clientKey));
    const routeId = url.searchParams.get("routeId")?.trim() ?? "";
    if (!isValidRouteId(routeId)) throw new BridgeRelayError(400, "invalid_request");
    const token = extractTunnelToken(request);
    if (!token) throw new BridgeRelayError(401, "invalid_token");
    const payload = await tunnelTokenSealer.unseal(deps.sealKeys, token, now());
    if (payload.routeId !== routeId) throw new BridgeRelayError(403, "route_mismatch");
    return { routeId: payload.routeId, hubId: payload.hubId };
  };

  const handleRequest = async (request: Request, ctx: BridgeRelayRequestContext): Promise<{ event: string; response: Response }> => {
    const url = new URL(request.url);
    const { pathname, search } = url;

    if (pathname === "/healthz") {
      if (request.method !== "GET") throw new BridgeRelayError(405, "method_not_allowed");
      return {
        event: "healthz",
        response: secureJsonResponse({ ok: true, ready: true, service: "kulo-bridge-relay" }),
      };
    }

    if (pathname === "/v1/tunnels/challenge") {
      if (request.method !== "POST") throw new BridgeRelayError(405, "method_not_allowed");
      await checkLimit("challenge", await E.hashClientScope(ctx.clientKey));
      // Accept optional JSON body `{ hubId }` or empty body.
      const rawBytes = await E.readBoundedBody(request, MAX_CONTROL_JSON_BYTES, () => new BridgeRelayError(413, "payload_too_large"));
      if (rawBytes.byteLength > 0) {
        let parsed: unknown;
        try { parsed = JSON.parse(E.utf8Decode(rawBytes)); } catch { throw new BridgeRelayError(400, "invalid_request"); }
        const checked = validateChallengeRequest(parsed);
        if (!checked.ok) throw new BridgeRelayError(400, "invalid_request");
      }
      const issued = now();
      const challenge = E.base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
      const expiresAt = issued + CHALLENGE_TTL_MS;
      await deps.authStore.issueChallenge({ challenge, expiresAt, now: issued });
      return {
        event: "challenge",
        response: secureJsonResponse({ challenge, expiresAt }),
      };
    }

    if (pathname === "/v1/tunnels/register") {
      if (request.method !== "POST") throw new BridgeRelayError(405, "method_not_allowed");
      await checkLimit("register", await E.hashClientScope(ctx.clientKey));
      if (secretHashPromise) {
        const provided = request.headers.get(BRIDGE_REGISTER_SECRET_HEADER) ?? "";
        const providedHash = await E.sha256(E.utf8Encode(provided));
        if (!E.constantTimeEqual(providedHash, await secretHashPromise)) {
          throw new BridgeRelayError(401, "invalid_register_secret");
        }
      }
      const body = await E.readValidatedJson<TunnelRegisterRequest, BridgeRelayErrorCode>(
        request,
        MAX_CONTROL_JSON_BYTES,
        validateRegisterRequest,
        (status, code) => new BridgeRelayError(status, code),
        { oversized: "payload_too_large", invalid: "invalid_request" },
      );
      const t = now();
      if (Math.abs(t - body.timestamp) > MAX_CLOCK_SKEW_MS) {
        throw new BridgeRelayError(401, "invalid_timestamp");
      }
      const consumed = await deps.authStore.consumeChallenge(body.challenge, t);
      if (!consumed) {
        throw new BridgeRelayError(401, "invalid_challenge");
      }
      const { keyHashHex, derivedRouteId } = await verifyHubRegistrationSignature({
        hubId: body.hubId,
        challenge: body.challenge,
        timestamp: body.timestamp,
        publicKeySpki: body.publicKeySpki,
        signature: body.signature,
      });
      if (body.preferredRouteId && body.preferredRouteId !== derivedRouteId) {
        throw new BridgeRelayError(403, "route_mismatch");
      }
      const expiresAt = t + TOKEN_TTL_MS;
      const tunnelToken = await tunnelTokenSealer.seal(
        deps.sealKeys,
        {
          v: 1,
          hubId: body.hubId,
          routeId: derivedRouteId,
          keyHash: keyHashHex,
          iat: t,
          exp: expiresAt,
        },
        t,
      );
      return {
        event: "register",
        response: secureJsonResponse({ routeId: derivedRouteId, tunnelToken, expiresAt }),
      };
    }

    if (pathname === "/v1/tunnels/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        throw new BridgeRelayError(426, "upgrade_required");
      }
      const meta = await authenticateWebSocketUpgrade(request, ctx);
      if (!deps.tunnelBroker.upgradeWebSocket) {
        throw new BridgeRelayError(426, "upgrade_required");
      }
      return {
        event: "ws",
        response: await deps.tunnelBroker.upgradeWebSocket(request, meta),
      };
    }

    if (
      pathname.startsWith("/b/")
      || pathname.startsWith("/.well-known/oauth-protected-resource/b/")
      || pathname.startsWith("/.well-known/oauth-authorization-server/b/")
    ) {
      if (!ALLOWED_FORWARD_METHODS.has(request.method.toUpperCase())) {
        throw new BridgeRelayError(405, "method_not_allowed");
      }
      const parsed = parseBridgeForwardPath(pathname, search);
      if (!parsed) {
        throw new BridgeRelayError(403, "forbidden_bridge_path");
      }
      if (!validateBridgeSubpath(parsed.subpath)) {
        throw new BridgeRelayError(403, "forbidden_bridge_path");
      }
      const clientHash = await E.hashClientScope(ctx.clientKey);
      await checkLimit("forward", `${parsed.routeId}:${clientHash}`);
      const reqBody = request.method === "GET" || request.method === "HEAD"
        ? new Uint8Array(0)
        : await E.readBoundedBody(request, MAX_BRIDGE_BODY_BYTES, () => new BridgeRelayError(413, "payload_too_large"));
      const forwarded = await deps.tunnelBroker.forwardHttp(parsed.routeId, {
        method: request.method.toUpperCase(),
        path: parsed.subpath,
        headers: sanitizeForwardHeaders(request.headers),
        body: reqBody,
      });
      const resHeaders = sanitizeResponseHeaders(forwarded.headers, {
        subpath: parsed.subpath,
        routeId: parsed.routeId,
      });
      const isNullBody = request.method === "HEAD" || forwarded.status === 204 || forwarded.status === 304 || forwarded.body.byteLength === 0;
      return {
        event: "forward",
        response: new Response(
          isNullBody ? null : E.toArrayBufferBytes(forwarded.body),
          { status: forwarded.status, headers: resHeaders },
        ),
      };
    }

    throw new BridgeRelayError(404, "not_found");
  };

  const fetch = async (request: Request, ctx: BridgeRelayRequestContext = {}): Promise<Response> => {
    let event = "unknown";
    let code: string | undefined;
    let response: Response;
    try {
      const result = await handleRequest(request, ctx);
      event = result.event;
      response = result.response;
    } catch (err) {
      const f = isBridgeRelayError(err) ? err : new BridgeRelayError(500, "internal_error");
      code = f.code;
      response = secureJsonResponse(
        { ok: false, code, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) },
        f.status,
        f.retryAfterMs,
      );
    }
    try {
      // Zero-payload audit log: event type, HTTP status, and error code only.
      deps.log?.({ event, status: response.status, ...(code ? { code } : {}) });
    } catch { /* observer error */ }
    return response;
  };

  return { fetch, authenticateWebSocketUpgrade };
}

export async function createConfiguredBridgeRelayHandler(
  env: BridgeRelayEnvironment,
  authStore: BridgeAuthStateStore,
  tunnelBroker: BridgeTunnelBroker,
  extra: Pick<BridgeRelayHandlerDeps, "now" | "rateLimits" | "log"> = {},
): Promise<{ settings: ParsedBridgeRelaySettings; handler: BridgeRelayHandlerBundle }> {
  const settings = await parseBridgeRelaySettings(env);
  const sealKeys = await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const handler = createBridgeRelayHandler({
    sealKeys,
    authStore,
    tunnelBroker,
    registerSecret: settings.registerSecret,
    ...extra,
  });
  return { settings, handler };
}
