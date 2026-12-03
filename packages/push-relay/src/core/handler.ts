import { verifyAppAttestAssertion, verifyAppAttestAttestation } from "./app-attest.js";
import type { ApnsJwtProvider } from "./apns-jwt.js";
import type { ApnsTransport, ApnsTransportInput } from "./apns-transport.js";
import { base64UrlEncode, constantTimeEqual, hexEncode, sha256, utf8Encode } from "./base64.js";
import { RelayError, type RelayErrorCode } from "./errors.js";
import { PUSH_RELAY_ATTEST_BODY_LIMIT, PUSH_RELAY_BODY_LIMIT, readRelayJson } from "./http.js";
import {
  validatePushRelayAssertRequest, validatePushRelayAttestRequest, validatePushRelayRevokeRequest,
  validatePushRelaySendRequest, validatePushRelaySendResponse, type PushRelayAssertRequest,
  type PushRelayAttestRequest, type PushRelayValidation,
} from "./schema.js";
import { deriveGrantRevocationKey, issueSealedRelayGrant, unsealRelayToken, type SealKeyRing } from "./sealed-token.js";
import type { AttestKeyRecord, RelayAttestStateStore } from "./state-store.js";
import { buildApnsPushHeaders, buildApnsPushPayload } from "./templates.js";

type Route = "health" | "challenge" | "attest" | "assert" | "push" | "revoke" | "unknown";
const routes: ReadonlyMap<string, Route> = new Map([
  ["/healthz", "health"], ["/v1/challenge", "challenge"], ["/v1/register/attest", "attest"],
  ["/v1/register/assert", "assert"], ["/v1/push", "push"], ["/v1/revoke", "revoke"],
]);
type RateBucket = "challenge" | "register" | "revoke" | "device" | "client";
const rateWindowMs = 60_000;
const circuitDurationMs = 60_000;
const defaultLimits: Record<RateBucket, number> = { challenge: 60, register: 60, revoke: 60, device: 120, client: 240 };

export interface PushRelayRequestContext { clientKey?: string }
export interface PushRelayLogEvent { event: Route; status: number; code?: RelayErrorCode }
export interface PushRelayCircuitState { until: number }
export interface PushRelayHandlerDeps {
  teamId: string;
  keyId: string;
  sealKeys: SealKeyRing;
  stateStore: RelayAttestStateStore;
  apnsJwt: ApnsJwtProvider;
  apnsTransport: ApnsTransport;
  attestMode?: "strict" | "secret";
  registerSecret?: string;
  allowSandbox?: boolean;
  trustedRoots?: readonly Uint8Array[];
  now?: () => number;
  challengeTtlMs?: number;
  rateLimits?: Partial<Record<RateBucket, number>>;
  circuitState?: PushRelayCircuitState;
  log?: (event: PushRelayLogEvent) => void;
}

function validated<T>(result: PushRelayValidation<T>): T {
  if (result.ok) return result.value;
  if (result.error.path[0] === "relayToken" && result.error.code !== "missing_field") {
    throw new RelayError(401, "invalid_relay_token");
  }
  throw new RelayError(400, "invalid_request");
}

function json(body: object, status = 200, retryAfterMs?: number): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  return Response.json(body, { status, headers });
}

export function createPushRelayHandler(deps: PushRelayHandlerDeps) {
  const { stateStore, teamId, keyId } = deps;
  const now = deps.now ?? Date.now;
  const mode = deps.attestMode ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  if (mode === "secret" && !deps.registerSecret) throw new TypeError("missing_register_secret");
  const secretHash = mode === "secret" ? sha256(utf8Encode(deps.registerSecret!)) : undefined;
  const challengeTtl = deps.challengeTtlMs ?? 5 * 60_000;
  const limits = { ...defaultLimits, ...deps.rateLimits };
  if (![challengeTtl, ...Object.values(limits)].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("invalid_relay_limits");
  }
  const circuit = deps.circuitState ?? { until: 0 };

  function checkCircuit() {
    const remaining = circuit.until - now();
    if (remaining > 0) throw new RelayError(503, "apns_circuit_open", remaining);
  }

  async function limit(bucket: RateBucket, subject: string) {
    const result = await stateStore.checkRateLimit(bucket + ":" + subject, limits[bucket], rateWindowMs, now());
    if (!result.allowed) throw new RelayError(429, "rate_limited", result.retryAfterMs);
  }

  async function clientScope(ctx: PushRelayRequestContext) {
    return ctx.clientKey ? hexEncode(await sha256(utf8Encode(ctx.clientKey))) : "unidentified";
  }

  async function attest(request: PushRelayAttestRequest) {
    let record: AttestKeyRecord;
    if (mode === "secret") {
      const { keyId, bundleId, platform, env } = request;
      const rpIdHashHex = hexEncode(await sha256(utf8Encode(teamId + "." + bundleId)));
      record = { keyId, bundleId, platform, env, rpIdHashHex, spkiB64Url: "", lastSignCount: 0, grantGeneration: 1 };
    } else {
      try {
        const proof = await verifyAppAttestAttestation(request, {
          teamId, now: now(), allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots,
        });
        record = { ...proof, lastSignCount: 0, grantGeneration: 1 };
      } catch { throw new RelayError(401, "invalid_attestation"); }
    }
    const saved = await stateStore.saveAttestRecord(record);
    if (!saved.ok) throw new RelayError(409, saved.code);
    return json(await issueSealedRelayGrant(deps.sealKeys, request, 1, now()));
  }

  async function renew(request: PushRelayAssertRequest) {
    const record = await stateStore.getAttestRecord(request.keyId);
    if (!record) throw new RelayError(401, "unknown_key");
    const expectedRpIdHash = hexEncode(await sha256(utf8Encode(teamId + "." + request.bundleId)));
    let nextSignCount = record.lastSignCount + 1;
    if (mode === "strict") {
      if (!record.spkiB64Url) throw new RelayError(401, "invalid_assertion");
      try { nextSignCount = await verifyAppAttestAssertion(request, record, { teamId }); }
      catch (error) {
        if (error instanceof Error && error.message === "stale_assertion_counter") throw new RelayError(409, "stale_assertion_counter");
        throw new RelayError(401, "invalid_assertion");
      }
    }
    const update = await stateStore.advanceAssertionCounter({
      keyId: request.keyId, nextSignCount, expectedRpIdHash, expectedBundleId: request.bundleId,
      expectedEnv: request.env, expectedPlatform: request.platform, now: now(),
    });
    if (!update.ok) throw new RelayError(update.code === "stale_assertion_counter" ? 409 : 401, update.code);
    return json(await issueSealedRelayGrant(deps.sealKeys, request, update.grantGeneration, now()));
  }

  async function register(http: Request, route: "attest" | "assert", ctx: PushRelayRequestContext) {
    const body = await readRelayJson(http, route === "attest" ? PUSH_RELAY_ATTEST_BODY_LIMIT : PUSH_RELAY_BODY_LIMIT);
    const request = route === "attest" ? validated(validatePushRelayAttestRequest(body)) : validated(validatePushRelayAssertRequest(body));
    await limit("register", await clientScope(ctx));
    if (secretHash) {
      const header = http.headers.get("X-Kulo-Relay-Register-Secret") ?? "";
      if (!constantTimeEqual(await sha256(utf8Encode(header)), await secretHash)) throw new RelayError(401, "invalid_register_secret");
    }
    if (!await stateStore.consumeChallenge(request.challenge, now())) throw new RelayError(401, "invalid_challenge");
    if (request.env === "sandbox" && !deps.allowSandbox) throw new RelayError(403, "sandbox_disabled");
    return "attestationObject" in request ? attest(request) : renew(request);
  }

  async function sendToApns(input: ApnsTransportInput) {
    checkCircuit();
    let result;
    try { result = await deps.apnsTransport.send(input); }
    catch { throw new RelayError(502, "apns_transport_error"); }
    const checked = validatePushRelaySendResponse(result);
    if (!checked.ok || checked.value.reason === "ApnsDeliveryUnknown"
      || checked.value.status < 200 || [204, 205, 304].includes(checked.value.status)) {
      throw new RelayError(502, "apns_transport_error");
    }
    return checked.value;
  }

  async function push(http: Request, ctx: PushRelayRequestContext) {
    checkCircuit();
    const request = validated(validatePushRelaySendRequest(await readRelayJson(http, PUSH_RELAY_BODY_LIMIT)));
    const sealed = await unsealRelayToken(deps.sealKeys, request.relayToken, now());
    if (sealed.env === "sandbox" && !deps.allowSandbox) throw new RelayError(403, "sandbox_disabled");
    const grantKey = deriveGrantRevocationKey(sealed.deviceHash, sealed.grantGeneration);
    if (await stateStore.isGrantRevoked(grantKey, now())) throw new RelayError(401, "relay_token_revoked");
    const rateNow = now();
    const clientBucket = ctx.clientKey ? "client:" + await clientScope(ctx) : undefined;
    const [deviceLimit, clientLimit] = await Promise.all([
      stateStore.checkRateLimit("device:" + sealed.deviceHash, limits.device, rateWindowMs, rateNow),
      clientBucket ? stateStore.checkRateLimit(clientBucket, limits.client, rateWindowMs, rateNow) : undefined,
    ]);
    if (!deviceLimit.allowed) throw new RelayError(429, "rate_limited", deviceLimit.retryAfterMs);
    if (clientLimit && !clientLimit.allowed) throw new RelayError(429, "rate_limited", clientLimit.retryAfterMs);
    const input = {
      env: sealed.env, apnsToken: sealed.apnsToken,
      payload: buildApnsPushPayload(request), headers: buildApnsPushHeaders(request, sealed),
    };
    const jwt = await deps.apnsJwt.getToken(now());
    let result = await sendToApns({ ...input, jwt });
    if (result.status === 403 && result.reason === "ExpiredProviderToken") {
      await deps.apnsJwt.invalidate(teamId, keyId, jwt);
      checkCircuit();
      const freshJwt = await deps.apnsJwt.getToken(now());
      result = await sendToApns({ ...input, jwt: freshJwt });
    }
    if (result.status === 403 && (result.reason === "InvalidProviderToken" || result.reason === "MissingProviderToken")) {
      circuit.until = now() + circuitDurationMs;
      await deps.apnsJwt.invalidate(teamId, keyId);
    }
    return json(result, result.status, result.retryAfterMs);
  }

  async function dispatch(http: Request, route: Route, ctx: PushRelayRequestContext): Promise<Response> {
    if (route === "unknown") throw new RelayError(404, "not_found");
    const isGet = route === "health" || route === "challenge";
    if (http.method !== (isGet ? "GET" : "POST")) throw new RelayError(405, "method_not_allowed");
    switch (route) {
      case "health": return json({ ok: true, attestMode: mode, ready: true });
      case "challenge": {
        await limit("challenge", await clientScope(ctx));
        const challenge = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
        const issued = now();
        const expiresAt = issued + challengeTtl;
        await stateStore.issueChallenge({ challenge, expiresAt, now: issued });
        return json({ challenge, expiresAt });
      }
      case "attest":
      case "assert": return register(http, route, ctx);
      case "push": return push(http, ctx);
      case "revoke": {
        const { relayToken } = validated(validatePushRelayRevokeRequest(await readRelayJson(http, PUSH_RELAY_BODY_LIMIT)));
        await limit("revoke", await clientScope(ctx));
        try {
          const sealed = await unsealRelayToken(deps.sealKeys, relayToken, now());
          await stateStore.revokeGrant(deriveGrantRevocationKey(sealed.deviceHash, sealed.grantGeneration), sealed.exp, now());
        } catch (error) {
          if (!(error instanceof RelayError && error.code === "relay_token_expired")) throw error;
        }
        return json({ ok: true });
      }
    }
  }

  return async (request: Request, ctx: PushRelayRequestContext = {}): Promise<Response> => {
    const event = routes.get(new URL(request.url).pathname) ?? "unknown";
    let response: Response;
    let code: RelayErrorCode | undefined;
    try { response = await dispatch(request, event, ctx); }
    catch (error) {
      const failure = error instanceof RelayError ? error : new RelayError(500, "internal_error");
      code = failure.code;
      response = json({ ok: false, code, retryAfterMs: failure.retryAfterMs }, failure.status, failure.retryAfterMs);
    }
    // Observability must never turn an already submitted push into a retry.
    try { deps.log?.({ event, status: response.status, ...(code ? { code } : {}) }); } catch { /* Observer failure. */ }
    return response;
  };
}
