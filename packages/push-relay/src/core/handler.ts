// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as A from "./apns.js";
import * as S from "./schema.js";

// --- State Store & App Attest Wrappers ---
export type AttestKeyRecord = E.BaseAttestKeyRecord<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>;
export type AssertionCounterUpdate = E.BaseAssertionCounterUpdate<S.RelayEnv, S.RelayPlatform, string>;
export interface RelayAttestStateStore extends E.BaseAttestStateStore<S.RelayEnv, S.RelayPlatform, S.RelayBundleId> {
  isGrantRevoked(grantKey: string, now: number): Promise<boolean>;
  revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void>;
}
export class InMemoryRelayStateStore
  extends E.BaseInMemoryAttestStore<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>
  implements RelayAttestStateStore {
  readonly #revoked = new E.ExpiringEntries<{ expiresAt: number }>(this.maxEntries);
  async isGrantRevoked(grantKey: string, now: number) {
    E.checkStateTime(now);
    return this.#revoked.get(grantKey, now) !== undefined;
  }
  async revokeGrant(grantKey: string, expiresAt: number, now: number) {
    E.checkStateTime(now, expiresAt);
    const prev = this.#revoked.get(grantKey, now);
    if (expiresAt <= now || (prev && prev.expiresAt >= expiresAt)) return;
    if (!this.#revoked.put(grantKey, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
  }
}
type ClientData = Pick<S.PushRelayAttestRequest, "challenge" | "kind" | "env" | "platform" | "bundleId" | "apnsToken">;
export const buildCanonicalClientData = (r: ClientData): Uint8Array<ArrayBuffer> =>
  E.nullJoin("kulo.app-attest.v1", r.challenge, r.kind, r.env, r.platform, r.bundleId, r.apnsToken);

// --- Configuration ---
export interface RelayEnvironment {
  APPLE_TEAM_ID?: string; APNS_KEY_ID?: string; APNS_PRIVATE_KEY_P8?: string;
  RELAY_SEAL_KEYS?: string; RELAY_ACTIVE_SEAL_KID?: string; ATTEST_MODE?: string;
  RELAY_REGISTER_SECRET?: string; ALLOW_SANDBOX_ATTEST?: string;
}
export async function parseRelaySettings(env: RelayEnvironment) {
  const { APNS_KEY_ID: keyId, APNS_PRIVATE_KEY_P8: p8 } = env;
  if (!keyId || !p8) throw new TypeError("missing_relay_configuration");
  const base = await E.parseEdgeBaseAuth({
    teamId: env.APPLE_TEAM_ID, sealKeysRaw: env.RELAY_SEAL_KEYS, activeSealKid: env.RELAY_ACTIVE_SEAL_KID,
    attestMode: env.ATTEST_MODE, registerSecret: env.RELAY_REGISTER_SECRET, allowSandboxRaw: env.ALLOW_SANDBOX_ATTEST,
    missingError: "missing_relay_configuration", teamIdError: "invalid_apns_identity",
  });
  if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new TypeError("invalid_apns_identity");
  const keyFingerprint = await A.computeApnsKeyFingerprint(p8);
  const fingerprint = [
    base.teamId, keyId, base.attestMode, base.allowSandbox ? "1" : "0",
    base.activeSealKid ?? "", base.sealDigest, keyFingerprint, base.secretDigest,
  ].join("\0");
  return { ...base, fingerprint, keyId, keyFingerprint, privateKeyPem: p8.replaceAll("\\n", "\n") } as const;
}
export type ParsedRelaySettings = Awaited<ReturnType<typeof parseRelaySettings>>;
export async function createConfiguredRelayHandler(env: RelayEnvironment, stateStore: RelayAttestStateStore, apnsTransport: A.ApnsTransport) {
  const s = await parseRelaySettings(env);
  const [sealKeys, apnsJwt] = await Promise.all([
    E.parseSealKeyRing(s.sealKeysRaw, s.activeSealKid),
    A.createApnsJwtProvider({ teamId: s.teamId, keyId: s.keyId, privateKeyPem: s.privateKeyPem }),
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
const DEFAULT_LIMITS: Record<RateBucket, number> = { challenge: 60, register: 60, revoke: 60, device: 120, client: 240 };
export interface PushRelayRequestContext { clientKey?: string }
export interface PushRelayLogEvent { event: Route; status: number; code?: S.RelayErrorCode }
export interface PushRelayCircuitState { until: number }
export interface PushRelayHandlerDeps {
  teamId: string; keyId: string; sealKeys: E.SealKeyRing; stateStore: RelayAttestStateStore;
  apnsJwt: A.ApnsJwtProvider; apnsTransport: A.ApnsTransport; attestMode?: "strict" | "secret";
  registerSecret?: string; allowSandbox?: boolean; trustedRoots?: readonly Uint8Array[];
  now?: () => number; challengeTtlMs?: number; rateLimits?: Partial<Record<RateBucket, number>>;
  circuitState?: PushRelayCircuitState; log?: (event: PushRelayLogEvent) => void;
}
const fail = (status: number, code: S.RelayErrorCode, retryAfterMs?: number) => new S.RelayError(status, code, retryAfterMs);

export function createPushRelayHandler(deps: PushRelayHandlerDeps) {
  const { stateStore: store, teamId, keyId } = deps;
  const circuit = deps.circuitState ?? { until: 0 };
  const kit = E.createEdgeHandlerKit<RateBucket, S.RelayErrorCode>({
    store, attestMode: deps.attestMode, registerSecret: deps.registerSecret,
    secretHeader: "X-Kulo-Relay-Register-Secret", allowSandbox: deps.allowSandbox,
    now: deps.now, challengeTtlMs: deps.challengeTtlMs, defaultLimits: DEFAULT_LIMITS,
    rateLimits: deps.rateLimits, limitsError: "invalid_relay_limits", fail,
  });
  const { now, mode, limits, checkLimit, checkAttestGate } = kit;
  const readJson = <T>(http: Request, limit: number, validate: (v: unknown) => E.ValidationResult<T>) =>
    E.readValidatedJson(http, limit, validate, fail, {
      oversized: "payload_too_large", invalid: "invalid_request", tokenFields: ["relayToken"], tokenCode: "invalid_relay_token",
    });
  const checkCircuit = () => {
    const rem = circuit.until - now();
    if (rem > 0) throw fail(503, "apns_circuit_open", rem);
  };
  async function register(http: Request, route: "attest" | "assert", ctx: PushRelayRequestContext) {
    const r = route === "attest"
      ? await readJson(http, S.PUSH_RELAY_ATTEST_BODY_LIMIT, S.validatePushRelayAttestRequest)
      : await readJson(http, S.PUSH_RELAY_BODY_LIMIT, S.validatePushRelayAssertRequest);
    await checkAttestGate(http, "register", r.challenge, r.env, ctx.clientKey);
    const gen = await E.completeAppleAttestFlow({
      mode, teamId, now: now(), allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots, store,
      keyId: r.keyId, env: r.env, platform: r.platform, bundleId: r.bundleId, clientData: buildCanonicalClientData(r),
      attestationObject: "attestationObject" in r ? r.attestationObject : undefined,
      assertion: "assertion" in r ? r.assertion : undefined, fail,
    });
    return E.jsonResponse(await S.issueSealedRelayGrant(deps.sealKeys, r, gen, now()));
  }
  async function sendToApns(input: A.ApnsTransportInput) {
    checkCircuit();
    if (input.canSend && !input.canSend()) return { ok: false, status: 409, reason: "EventExpired" } as S.PushRelaySendResponse;
    let result;
    try { result = await deps.apnsTransport.send(input); } catch { throw fail(502, "apns_transport_error"); }
    const checked = S.validatePushRelaySendResponse(result);
    if (!checked.ok || checked.value.reason === "ApnsDeliveryUnknown"
      || checked.value.status < 200 || [204, 205, 304].includes(checked.value.status)) throw fail(502, "apns_transport_error");
    return checked.value;
  }
  async function push(http: Request, ctx: PushRelayRequestContext) {
    checkCircuit();
    const r = await readJson(http, S.PUSH_RELAY_BODY_LIMIT, S.validatePushRelaySendRequest);
    const s = await S.unsealRelayToken(deps.sealKeys, r.relayToken, now());
    if (s.env === "sandbox" && !deps.allowSandbox) throw fail(403, "sandbox_disabled");
    if (await store.isGrantRevoked(S.deriveGrantRevocationKey(s.deviceHash, s.grantGeneration), now())) throw fail(401, "relay_token_revoked");
    const rateNow = now();
    const clientBucket = ctx.clientKey ? `client:${await E.hashClientScope(ctx.clientKey)}` : undefined;
    const lims = await Promise.all([
      store.checkRateLimit(`device:${s.deviceHash}`, limits.device, 60_000, rateNow),
      clientBucket ? store.checkRateLimit(clientBucket, limits.client, 60_000, rateNow) : undefined,
    ]);
    for (const l of lims) if (l && !l.allowed) throw fail(429, "rate_limited", l.retryAfterMs);
    const input = {
      env: s.env, apnsToken: s.apnsToken, payload: S.buildApnsPushPayload(r), headers: S.buildApnsPushHeaders(r, s),
      ...(r.expiration ? { canSend: () => now() < r.expiration! * 1000 } : {}),
    };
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
    return E.jsonResponse(res, res.status, res.retryAfterMs);
  }
  async function dispatch(http: Request, route: Route, ctx: PushRelayRequestContext): Promise<Response> {
    if (route === "unknown") throw fail(404, "not_found");
    if (http.method !== (route === "health" || route === "challenge" ? "GET" : "POST")) throw fail(405, "method_not_allowed");
    if (route === "health") return kit.healthResponse();
    if (route === "challenge") return kit.handleChallenge("challenge", ctx.clientKey);
    if (route === "attest" || route === "assert") return register(http, route, ctx);
    if (route === "push") return push(http, ctx);
    const { relayToken } = await readJson(http, S.PUSH_RELAY_BODY_LIMIT, S.validatePushRelayRevokeRequest);
    await checkLimit("revoke", await E.hashClientScope(ctx.clientKey));
    try {
      const s = await S.unsealRelayToken(deps.sealKeys, relayToken, now());
      await store.revokeGrant(S.deriveGrantRevocationKey(s.deviceHash, s.grantGeneration), s.exp, now());
    } catch (err) { if (!(err instanceof S.RelayError && err.code === "relay_token_expired")) throw err; }
    return E.jsonResponse({ ok: true });
  }
  return E.createEdgeFetch<Route, S.RelayErrorCode, PushRelayRequestContext>({
    routes: ROUTES, unknownRoute: "unknown", internalCode: "internal_error",
    isError: (err): err is S.RelayError => err instanceof S.RelayError, dispatch, log: deps.log,
  });
}
