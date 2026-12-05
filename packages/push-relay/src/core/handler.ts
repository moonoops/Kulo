// SPDX-License-Identifier: Apache-2.0
import {
  BaseInMemoryAttestStore, checkStateTime, completeAppleAttestFlow, createEdgeFetch,
  evaluateAssertionCounter, evaluateRateWindow, ExpiringEntries, hashClientScope,
  issueEdgeChallengeResponse, jsonResponse, parseEdgeBaseAuth, parseSealKeyRing,
  projectAttestRecord, sha256, utf8Encode, verifyCoreAppAttestAssertion,
  verifyCoreAppAttestAttestation, verifyRegisterSecretHeader,
  type AdvanceAssertionResult, type BaseAssertionCounterUpdate, type BaseAttestKeyRecord,
  type BaseAttestStateStore, type CertificateChainOptions, type IssuedChallenge,
  type RateLimitResult, type RateWindow, type SaveAttestResult, type SealKeyRing,
} from "@kulo/edge-core";
import {
  computeApnsKeyFingerprint, createApnsJwtProvider, type ApnsJwtProvider,
  type ApnsTransport, type ApnsTransportInput,
} from "./apns.js";
import {
  buildApnsPushHeaders, buildApnsPushPayload, deriveGrantRevocationKey, issueSealedRelayGrant,
  PUSH_RELAY_ATTEST_BODY_LIMIT, PUSH_RELAY_BODY_LIMIT, readRelayJson, RelayError, unsealRelayToken,
  validatePushRelayAssertRequest, validatePushRelayAttestRequest, validatePushRelayRevokeRequest,
  validatePushRelaySendRequest, validatePushRelaySendResponse,
  type PushRelayAssertRequest, type PushRelayAttestRequest, type PushRelayValidation,
  type RelayBundleId, type RelayEnv, type RelayErrorCode, type RelayPlatform,
} from "./schema.js";

export {
  checkStateTime, evaluateAssertionCounter, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type IssuedChallenge, type RateLimitResult, type RateWindow, type SaveAttestResult,
};

// --- State Store & App Attest Wrappers ---

export type AttestKeyRecord = BaseAttestKeyRecord<RelayEnv, RelayPlatform, RelayBundleId>;
export type AssertionCounterUpdate = BaseAssertionCounterUpdate<RelayEnv, RelayPlatform, string>;

export interface RelayAttestStateStore extends BaseAttestStateStore<RelayEnv, RelayPlatform, RelayBundleId> {
  isGrantRevoked(grantKey: string, now: number): Promise<boolean>;
  revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void>;
}

export class InMemoryRelayStateStore
  extends BaseInMemoryAttestStore<RelayEnv, RelayPlatform, RelayBundleId>
  implements RelayAttestStateStore {
  readonly #revoked: ExpiringEntries<{ expiresAt: number }>;
  constructor(maxEntries = 10_000) { super(maxEntries); this.#revoked = new ExpiringEntries(maxEntries); }
  async isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    checkStateTime(now);
    return this.#revoked.get(grantKey, now) !== undefined;
  }
  async revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    checkStateTime(now); checkStateTime(expiresAt);
    const prev = this.#revoked.get(grantKey, now);
    if (expiresAt <= now || (prev && prev.expiresAt >= expiresAt)) return;
    if (!this.#revoked.put(grantKey, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
  }
}

type ClientData = Pick<PushRelayAttestRequest, "challenge" | "kind" | "env" | "platform" | "bundleId" | "apnsToken">;
export const buildCanonicalClientData = (r: ClientData): Uint8Array<ArrayBuffer> =>
  utf8Encode(["kulo.app-attest.v1", r.challenge, r.kind, r.env, r.platform, r.bundleId, r.apnsToken].join("\0"));

export async function verifyAppAttestAttestation(
  input: PushRelayAttestRequest, options: CertificateChainOptions & { teamId: string; allowSandbox?: boolean },
): Promise<Omit<AttestKeyRecord, "lastSignCount" | "grantGeneration" | "aaguid"> & { aaguid: string }> {
  const parsed = validatePushRelayAttestRequest(input);
  if (!parsed.ok) throw new Error("Invalid App Attest registration");
  const r = parsed.value;
  return verifyCoreAppAttestAttestation({
    keyId: r.keyId, env: r.env, platform: r.platform, bundleId: r.bundleId,
    attestationObject: r.attestationObject, clientData: buildCanonicalClientData(r),
  }, options);
}

export async function verifyAppAttestAssertion(
  input: PushRelayAssertRequest, record: AttestKeyRecord, options: { teamId: string },
): Promise<number> {
  const parsed = validatePushRelayAssertRequest(input);
  if (!parsed.ok) throw new Error("Invalid App Attest assertion request");
  const r = parsed.value;
  return verifyCoreAppAttestAssertion({
    keyId: r.keyId, env: r.env, platform: r.platform, bundleId: r.bundleId,
    assertion: r.assertion, clientData: buildCanonicalClientData(r),
  }, record, options);
}

// --- Configuration ---

export interface RelayEnvironment {
  APPLE_TEAM_ID?: string; APNS_KEY_ID?: string; APNS_PRIVATE_KEY_P8?: string;
  RELAY_SEAL_KEYS?: string; RELAY_ACTIVE_SEAL_KID?: string; ATTEST_MODE?: string;
  RELAY_REGISTER_SECRET?: string; ALLOW_SANDBOX_ATTEST?: string;
}

export interface ParsedRelaySettings {
  readonly fingerprint: string; readonly teamId: string; readonly keyId: string; readonly keyFingerprint: string;
  readonly privateKeyPem: string; readonly sealKeysRaw: string; readonly activeSealKid?: string;
  readonly attestMode: "strict" | "secret"; readonly registerSecret?: string; readonly allowSandbox: boolean;
}

export async function parseRelaySettings(env: RelayEnvironment): Promise<ParsedRelaySettings> {
  const { APNS_KEY_ID: keyId, APNS_PRIVATE_KEY_P8: p8 } = env;
  if (!keyId || !p8) throw new TypeError("missing_relay_configuration");
  const base = await parseEdgeBaseAuth({
    teamId: env.APPLE_TEAM_ID, sealKeysRaw: env.RELAY_SEAL_KEYS, activeSealKid: env.RELAY_ACTIVE_SEAL_KID,
    attestMode: env.ATTEST_MODE, registerSecret: env.RELAY_REGISTER_SECRET, allowSandboxRaw: env.ALLOW_SANDBOX_ATTEST,
    missingError: "missing_relay_configuration", teamIdError: "invalid_apns_identity",
  });
  if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new TypeError("invalid_apns_identity");
  const keyFingerprint = await computeApnsKeyFingerprint(p8);
  const fingerprint = [
    base.teamId, keyId, base.attestMode, base.allowSandbox ? "1" : "0",
    base.activeSealKid ?? "", base.sealDigest, keyFingerprint, base.secretDigest,
  ].join("\0");
  return { ...base, fingerprint, keyId, keyFingerprint, privateKeyPem: p8.replaceAll("\\n", "\n") };
}

export async function createConfiguredRelayHandler(
  env: RelayEnvironment, stateStore: RelayAttestStateStore, apnsTransport: ApnsTransport,
) {
  const s = await parseRelaySettings(env);
  const [sealKeys, apnsJwt] = await Promise.all([
    parseSealKeyRing(s.sealKeysRaw, s.activeSealKid),
    createApnsJwtProvider({ teamId: s.teamId, keyId: s.keyId, privateKeyPem: s.privateKeyPem }),
  ]);
  return createPushRelayHandler({ ...s, sealKeys, apnsJwt, stateStore, apnsTransport });
}

// --- HTTP Handler ---

type Route = "health" | "challenge" | "attest" | "assert" | "push" | "revoke" | "unknown";
const ROUTES: ReadonlyMap<string, Route> = new Map([
  ["/healthz", "health"], ["/v1/challenge", "challenge"], ["/v1/register/attest", "attest"],
  ["/v1/register/assert", "assert"], ["/v1/push", "push"], ["/v1/revoke", "revoke"],
]);
type RateBucket = "challenge" | "register" | "revoke" | "device" | "client";
const RATE_WINDOW_MS = 60_000;
const DEFAULT_LIMITS: Record<RateBucket, number> = { challenge: 60, register: 60, revoke: 60, device: 120, client: 240 };

export interface PushRelayRequestContext { clientKey?: string }
export interface PushRelayLogEvent { event: Route; status: number; code?: RelayErrorCode }
export interface PushRelayCircuitState { until: number }
export interface PushRelayHandlerDeps {
  teamId: string; keyId: string; sealKeys: SealKeyRing; stateStore: RelayAttestStateStore;
  apnsJwt: ApnsJwtProvider; apnsTransport: ApnsTransport; attestMode?: "strict" | "secret";
  registerSecret?: string; allowSandbox?: boolean; trustedRoots?: readonly Uint8Array[];
  now?: () => number; challengeTtlMs?: number; rateLimits?: Partial<Record<RateBucket, number>>;
  circuitState?: PushRelayCircuitState; log?: (event: PushRelayLogEvent) => void;
}

function validated<T>(res: PushRelayValidation<T>): T {
  if (res.ok) return res.value;
  if (res.error.path[0] === "relayToken" && res.error.code !== "missing_field") throw new RelayError(401, "invalid_relay_token");
  throw new RelayError(400, "invalid_request");
}

export function createPushRelayHandler(deps: PushRelayHandlerDeps) {
  const { stateStore, teamId, keyId } = deps;
  const now = deps.now ?? Date.now;
  const mode = deps.attestMode ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  if (mode === "secret" && !deps.registerSecret) throw new TypeError("missing_register_secret");
  const secretHash = mode === "secret" ? sha256(utf8Encode(deps.registerSecret!)) : undefined;
  const challengeTtl = deps.challengeTtlMs ?? 5 * 60_000;
  const limits = { ...DEFAULT_LIMITS, ...deps.rateLimits };
  if (![challengeTtl, ...Object.values(limits)].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("invalid_relay_limits");
  }
  const circuit = deps.circuitState ?? { until: 0 };

  const checkCircuit = () => { const rem = circuit.until - now(); if (rem > 0) throw new RelayError(503, "apns_circuit_open", rem); };
  const checkLimit = async (bucket: RateBucket, subject: string) => {
    const r = await stateStore.checkRateLimit(`${bucket}:${subject}`, limits[bucket], RATE_WINDOW_MS, now());
    if (!r.allowed) throw new RelayError(429, "rate_limited", r.retryAfterMs);
  };

  async function register(http: Request, route: "attest" | "assert", ctx: PushRelayRequestContext) {
    const body = await readRelayJson(http, route === "attest" ? PUSH_RELAY_ATTEST_BODY_LIMIT : PUSH_RELAY_BODY_LIMIT);
    const req = route === "attest" ? validated(validatePushRelayAttestRequest(body)) : validated(validatePushRelayAssertRequest(body));
    await checkLimit("register", await hashClientScope(ctx.clientKey));
    await verifyRegisterSecretHeader(http, "X-Kulo-Relay-Register-Secret", secretHash, () => new RelayError(401, "invalid_register_secret"));
    if (!await stateStore.consumeChallenge(req.challenge, now())) throw new RelayError(401, "invalid_challenge");
    if (req.env === "sandbox" && !deps.allowSandbox) throw new RelayError(403, "sandbox_disabled");
    const gen = await completeAppleAttestFlow({
      mode, teamId, now: now(), allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots, store: stateStore,
      keyId: req.keyId, env: req.env, platform: req.platform, bundleId: req.bundleId,
      clientData: buildCanonicalClientData(req),
      attestationObject: "attestationObject" in req ? req.attestationObject : undefined,
      assertion: "assertion" in req ? req.assertion : undefined,
      fail: (status, code) => new RelayError(status, code),
    });
    return jsonResponse(await issueSealedRelayGrant(deps.sealKeys, req, gen, now()));
  }

  async function sendToApns(input: ApnsTransportInput) {
    checkCircuit();
    let result;
    try { result = await deps.apnsTransport.send(input); } catch { throw new RelayError(502, "apns_transport_error"); }
    const checked = validatePushRelaySendResponse(result);
    if (!checked.ok || checked.value.reason === "ApnsDeliveryUnknown"
      || checked.value.status < 200 || [204, 205, 304].includes(checked.value.status)) {
      throw new RelayError(502, "apns_transport_error");
    }
    return checked.value;
  }

  async function push(http: Request, ctx: PushRelayRequestContext) {
    checkCircuit();
    const req = validated(validatePushRelaySendRequest(await readRelayJson(http, PUSH_RELAY_BODY_LIMIT)));
    const sealed = await unsealRelayToken(deps.sealKeys, req.relayToken, now());
    if (sealed.env === "sandbox" && !deps.allowSandbox) throw new RelayError(403, "sandbox_disabled");
    if (await stateStore.isGrantRevoked(deriveGrantRevocationKey(sealed.deviceHash, sealed.grantGeneration), now())) {
      throw new RelayError(401, "relay_token_revoked");
    }
    const rateNow = now();
    const clientBucket = ctx.clientKey ? `client:${await hashClientScope(ctx.clientKey)}` : undefined;
    const [devLim, cliLim] = await Promise.all([
      stateStore.checkRateLimit(`device:${sealed.deviceHash}`, limits.device, RATE_WINDOW_MS, rateNow),
      clientBucket ? stateStore.checkRateLimit(clientBucket, limits.client, RATE_WINDOW_MS, rateNow) : undefined,
    ]);
    if (!devLim.allowed) throw new RelayError(429, "rate_limited", devLim.retryAfterMs);
    if (cliLim && !cliLim.allowed) throw new RelayError(429, "rate_limited", cliLim.retryAfterMs);
    const input = { env: sealed.env, apnsToken: sealed.apnsToken, payload: buildApnsPushPayload(req), headers: buildApnsPushHeaders(req, sealed) };
    const jwt = await deps.apnsJwt.getToken(now());
    let res = await sendToApns({ ...input, jwt });
    if (res.status === 403 && res.reason === "ExpiredProviderToken") {
      await deps.apnsJwt.invalidate(teamId, keyId, jwt);
      checkCircuit();
      res = await sendToApns({ ...input, jwt: await deps.apnsJwt.getToken(now()) });
    }
    if (res.status === 403 && (res.reason === "InvalidProviderToken" || res.reason === "MissingProviderToken")) {
      circuit.until = now() + 60_000;
      await deps.apnsJwt.invalidate(teamId, keyId);
    }
    return jsonResponse(res, res.status, res.retryAfterMs);
  }

  async function dispatch(http: Request, route: Route, ctx: PushRelayRequestContext): Promise<Response> {
    if (route === "unknown") throw new RelayError(404, "not_found");
    if (http.method !== (route === "health" || route === "challenge" ? "GET" : "POST")) throw new RelayError(405, "method_not_allowed");
    if (route === "health") return jsonResponse({ ok: true, attestMode: mode, ready: true });
    if (route === "challenge") {
      await checkLimit("challenge", await hashClientScope(ctx.clientKey));
      return issueEdgeChallengeResponse(stateStore, now, challengeTtl);
    }
    if (route === "attest" || route === "assert") return register(http, route, ctx);
    if (route === "push") return push(http, ctx);
    const { relayToken } = validated(validatePushRelayRevokeRequest(await readRelayJson(http, PUSH_RELAY_BODY_LIMIT)));
    await checkLimit("revoke", await hashClientScope(ctx.clientKey));
    try {
      const sealed = await unsealRelayToken(deps.sealKeys, relayToken, now());
      await stateStore.revokeGrant(deriveGrantRevocationKey(sealed.deviceHash, sealed.grantGeneration), sealed.exp, now());
    } catch (err) { if (!(err instanceof RelayError && err.code === "relay_token_expired")) throw err; }
    return jsonResponse({ ok: true });
  }

  const run = createEdgeFetch<Route, RelayErrorCode, PushRelayRequestContext>({
    routes: ROUTES, unknownRoute: "unknown", internalCode: "internal_error",
    isError: (err): err is RelayError => err instanceof RelayError, dispatch, log: deps.log,
  });
  return (request: Request, ctx: PushRelayRequestContext = {}) => run(request, ctx);
}
