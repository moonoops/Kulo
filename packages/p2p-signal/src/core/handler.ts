// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as K from "./crypto.js";
import type * as R from "./room-engine.js";
import * as S from "./schema.js";
import * as T from "./turn.js";

// --- Auth State Store & Pairing Concurrency Slots ---
export type SignalAttestKeyRecord = E.BaseAttestKeyRecord<S.SignalEnv, S.SignalPlatform, S.SignalBundleId>;
export interface PairingSlotEntry { sessionId: string; expiresAt: number }
export interface SignalAuthStateStore extends E.BaseAttestStateStore<S.SignalEnv, S.SignalPlatform, S.SignalBundleId> {
  consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean>;
  nextDeviceGrantGeneration(keyId: string, env: S.SignalEnv, platform: S.SignalPlatform, bundleId: S.SignalBundleId, now: number): Promise<number>;
  acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<E.RateLimitResult>;
  releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void>;
  getTurnGuardState?(now: number): Promise<S.TurnGuardState | undefined>;
  setTurnGuardState?(state: S.TurnGuardState): Promise<void>;
}
export function prunePairingSlots(entries: readonly PairingSlotEntry[] | undefined, sessionId: string, now: number) {
  const rem = (entries ?? []).filter(e => e.expiresAt > now && e.sessionId !== sessionId);
  return { rem, maxExp: rem.reduce((m, e) => Math.max(m, e.expiresAt), now + 1) };
}
export function evaluatePairingSlots(
  prev: readonly PairingSlotEntry[] | undefined, sessionId: string, maxConcurrent: number, expiresAt: number, now: number,
): { result: E.RateLimitResult; next?: PairingSlotEntry[]; maxExp?: number } {
  E.checkStateTime(now, expiresAt);
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError("invalid_pairing_concurrency");
  const live = prunePairingSlots(prev, sessionId, now).rem;
  if (live.length >= maxConcurrent) {
    const earliest = live.reduce((min, item) => Math.min(min, item.expiresAt), Infinity);
    return { result: { allowed: false, remaining: 0, retryAfterMs: Math.max(1, earliest - now) } };
  }
  const next = [...live, { sessionId, expiresAt }];
  return { result: { allowed: true, remaining: maxConcurrent - next.length }, next, maxExp: next.reduce((m, i) => Math.max(m, i.expiresAt), expiresAt) };
}
export class InMemorySignalAuthStateStore
  extends E.BaseInMemoryAttestStore<S.SignalEnv, S.SignalPlatform, S.SignalBundleId>
  implements SignalAuthStateStore {
  readonly #nonces = new E.ExpiringEntries<{ expiresAt: number }>(this.maxEntries);
  readonly #slots = new E.ExpiringEntries<{ expiresAt: number; entries: PairingSlotEntry[] }>(this.maxEntries);
  #turnGuard?: S.TurnGuardState;
  async getTurnGuardState() { return this.#turnGuard ? { ...this.#turnGuard } : undefined; }
  async setTurnGuardState(state: S.TurnGuardState) { this.#turnGuard = { ...state }; }
  async consumeOneTimeNonce(ns: string, nonce: string, expiresAt: number, now: number) {
    E.checkStateTime(now, expiresAt);
    const key = `${ns}:${nonce}`;
    if (expiresAt <= now || this.#nonces.get(key, now)) return false;
    if (!this.#nonces.put(key, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
    return true;
  }
  async nextDeviceGrantGeneration(keyId: string, env: S.SignalEnv, platform: S.SignalPlatform, bundleId: S.SignalBundleId, now: number) {
    E.checkStateTime(now);
    const storeKey = platform === "android" ? `play-key:${keyId}` : keyId;
    const ex = this.keys.get(storeKey);
    if (!ex) {
      if (this.keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
      this.keys.set(storeKey, { keyId, spkiB64Url: "", rpIdHashHex: "", env, platform, bundleId, lastSignCount: 0, grantGeneration: 1 });
      return 1;
    }
    if (ex.platform !== platform) throw new Error("key_platform_mismatch");
    if (ex.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
    return ++ex.grantGeneration;
  }
  async acquirePairingSlot(ipHash: string, sid: string, max: number, exp: number, now: number): Promise<E.RateLimitResult> {
    E.checkStateTime(now);
    const { result, next, maxExp } = evaluatePairingSlots(this.#slots.get(ipHash, now)?.entries, sid, max, exp, now);
    return next && !this.#slots.put(ipHash, { expiresAt: maxExp!, entries: next }, now)
      ? { allowed: false, remaining: 0, retryAfterMs: this.#slots.retryAfter(now) } : result;
  }
  async releasePairingSlot(ipHash: string, sid: string, now: number) {
    E.checkStateTime(now);
    const ex = this.#slots.get(ipHash, now);
    if (!ex) return;
    const { rem, maxExp } = prunePairingSlots(ex.entries, sid, now);
    if (!rem.length) return this.#slots.delete(ipHash);
    this.#slots.put(ipHash, { expiresAt: maxExp, entries: rem }, now);
  }
}

// --- Signal HTTP & Edge Pre-Auth Handler ---
type Route =
  | "health" | "challenge" | "signal_grant" | "signal_revoke" | "signal_turn_credentials"
  | "pairing_session" | "pairing_join" | "room_ws" | "pairing_ws" | "unknown";
const ROUTES: ReadonlyMap<string, Route> = new Map([
  ["/healthz", "health"], ["/v1/challenge", "challenge"], ["/v1/signal/grant", "signal_grant"],
  ["/v1/signal/revoke", "signal_revoke"], ["/v1/signal/turn-credentials", "signal_turn_credentials"],
  ["/v1/pairing/session", "pairing_session"], ["/v1/pairing/join", "pairing_join"],
  ["/v1/room/ws", "room_ws"], ["/v1/pairing/ws", "pairing_ws"],
]);
export type SignalRateBucket = "challenge" | "grant" | "revoke" | "pairing_session_hour" | "pairing_join" | "turn_dev" | "turn_dev_hour";
const DEFAULT_LIMITS: Record<SignalRateBucket, number> = {
  challenge: 60, grant: 60, revoke: 60, pairing_session_hour: 10, pairing_join: 30, turn_dev: 4, turn_dev_hour: 6,
};
const PAIRING_STATUS: Record<string, number> = { pairing_session_not_found: 404, pairing_session_expired: 410, pairing_slot_taken: 409 };

export interface SignalRoomBroker {
  initPairingSession(sessionId: string, session: Omit<R.PersistedPairingSession, "clientJoined">): Promise<void>;
  joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<R.PairingJoinOutcome>;
  cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean>;
  revokeRoom(roomId: string, command: R.RoomRevokeCommand, now: number): Promise<R.RoomRevokeResult>;
  upgradeWebSocket?(request: Request, peer: R.ConnectPeerParams): Promise<Response>;
}
export interface SignalRequestContext { clientKey?: string }
export interface SignalLogEvent { event: Route; status: number; code?: S.SignalErrorCode }
export interface SignalHandlerDeps {
  teamId: string; sealKeys: E.SealKeyRing; authStore: SignalAuthStateStore; roomBroker: SignalRoomBroker;
  attestMode?: "strict" | "secret"; registerSecret?: string; allowSandbox?: boolean; requireHubWsProof?: boolean;
  deferHubWsNonceToRoom?: boolean;
  trustedRoots?: readonly Uint8Array[]; playIntegrityCertDigests?: readonly string[];
  playIntegrityPublicKeys?: ReadonlyMap<string, E.WebCryptoKey> | readonly K.PlayIntegrityJwk[];
  decodePlayIntegrityToken?: (token: string) => Promise<K.PlayIntegrityPayload>;
  iceServers?: readonly S.SignalIceServer[]; now?: () => number; challengeTtlMs?: number;
  maxVoucherTtlMs?: number; maxConcurrentPairingPerIp?: number;
  turnProvider?: T.TurnCredentialsProvider; turnTtlSeconds?: number;
  turnBudgetDegradeGb?: number; turnBudgetHardStopGb?: number; turnGuardOverrideMode?: S.TurnGuardMode;
  rateLimits?: Partial<Record<SignalRateBucket, number>>; log?: (event: SignalLogEvent) => void;
}
export interface SignalHandlerBundle {
  fetch(request: Request, ctx?: SignalRequestContext): Promise<Response>;
  authenticateWebSocketUpgrade(request: Request): Promise<R.ConnectPeerParams>;
}
const bearerOf = (req: Request) => /^Bearer\s+([^\s]+)$/.exec((req.headers.get("authorization") ?? "").trim())?.[1];
const fail = (status: number, code: S.SignalErrorCode, retryAfterMs?: number) => new S.SignalError(status, code, retryAfterMs);

export function createSignalHandler(deps: SignalHandlerDeps): SignalHandlerBundle {
  const { authStore: store, roomBroker: broker, teamId, sealKeys: ring } = deps;
  const maxPairing = deps.maxConcurrentPairingPerIp ?? 2;
  const turnTtlSeconds = deps.turnTtlSeconds ?? S.DEFAULT_TURN_TTL_SECONDS;
  const iceServers = deps.iceServers ?? S.DEFAULT_ICE_SERVERS;
  const kit = E.createEdgeHandlerKit<SignalRateBucket, S.SignalErrorCode>({
    store, attestMode: deps.attestMode, registerSecret: deps.registerSecret,
    secretHeader: "X-Kulo-Signal-Register-Secret", allowSandbox: deps.allowSandbox,
    now: deps.now, challengeTtlMs: deps.challengeTtlMs, defaultLimits: DEFAULT_LIMITS,
    rateLimits: deps.rateLimits, extraPositive: [maxPairing], limitsError: "invalid_signal_limits", fail,
  });
  const { now, mode, checkLimit, checkAttestGate } = kit;
  const readJson = <T>(http: Request, limit: number, validate: (v: unknown) => E.ValidationResult<T>) =>
    E.readValidatedJson(http, limit, validate, fail, {
      oversized: "payload_too_large", invalid: "invalid_request",
      tokenFields: ["clientSignalToken", "hubSignalToken"], tokenCode: "invalid_signal_token",
    });
  const pairingReply = (extra: object, expiresAt: number, t: number) => {
    const ice = S.resolveIceConfig(iceServers, t);
    return E.jsonResponse({ ...extra, expiresAt, iceServers: ice.iceServers, ...(ice.expiresAt !== undefined ? { iceExpiresAt: ice.expiresAt } : {}) });
  };
  async function verifyProof(proof: S.HardwareAttestationProof, env: S.SignalEnv, clientData: Uint8Array) {
    const t = now();
    const deviceHash = await S.deriveSignalDeviceHash(proof.attestPlatform, proof.keyId);
    if (proof.attestPlatform === "apple_app_attest") {
      const grantGeneration = await E.completeAppleAttestFlow({
        mode, teamId, now: t, allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots, store,
        keyId: proof.keyId, env, platform: proof.platform, bundleId: proof.bundleId, clientData,
        attestationObject: proof.attestationObject, assertion: proof.assertion, fail,
      });
      return { deviceHash, grantGeneration };
    }
    if (mode === "strict") {
      try {
        await K.verifyPlayIntegrityToken(proof.integrityToken, {
          expectedPackageName: proof.bundleId, allowedCertDigests: deps.playIntegrityCertDigests ?? [],
          clientData, now: t, publicKeys: deps.playIntegrityPublicKeys, decodeToken: deps.decodePlayIntegrityToken,
        });
      } catch { throw fail(401, "invalid_play_integrity"); }
    }
    return { deviceHash, grantGeneration: await store.nextDeviceGrantGeneration(proof.keyId, env, proof.platform, proof.bundleId, t) };
  }
  async function handleGrant(http: Request, ctx: SignalRequestContext) {
    const r = await readJson(http, S.SIGNAL_ATTEST_BODY_LIMIT, S.validateSignalGrantRequest);
    const t = await checkAttestGate(http, "grant", r.challenge, r.env, ctx.clientKey);
    if (!await K.verifyHubGrantVoucher({ ...r, now: t, maxVoucherTtlMs: deps.maxVoucherTtlMs })) throw fail(401, "invalid_voucher");
    const { deviceHash, grantGeneration } = await verifyProof(r, r.env, K.buildSignalAttestClientData(r));
    const iat = now();
    const exp = iat + S.signalTokenTtlForEnv(r.env);
    const base = {
      v: 1 as const, roomId: r.roomId, hubId: r.hubId, deviceHash, spkiSHA256: r.spkiSHA256,
      roomEpoch: r.roomEpoch, grantGeneration, env: r.env, platform: r.platform, iat, exp,
    };
    const clientSignalToken = await S.sealSignalToken(ring, { ...base, scope: "client", deviceId: r.deviceId }, iat);
    const hubSignalToken = r.includeHubToken === false ? undefined
      : await S.sealSignalToken(ring, { ...base, scope: "hub", roomPublicKey: r.roomPublicKey }, iat);
    return E.jsonResponse({
      clientSignalToken, ...(hubSignalToken ? { hubSignalToken } : {}),
      roomId: r.roomId, roomEpoch: r.roomEpoch, expiresAt: exp, grantGeneration,
    });
  }
  async function handleRevoke(http: Request, ctx: SignalRequestContext) {
    const r = await readJson(http, S.SIGNAL_BODY_LIMIT, S.validateSignalRevokeRequest);
    await checkLimit("revoke", await E.hashClientScope(ctx.clientKey));
    const t = now();
    if ("clientSignalToken" in r) {
      try {
        const s = await S.unsealSignalToken(ring, r.clientSignalToken, t);
        if (s.scope !== "client") throw fail(401, "invalid_signal_token");
        await broker.revokeRoom(s.roomId, { target: { deviceHash: s.deviceHash, grantGeneration: s.grantGeneration, expiresAt: s.exp } }, t);
      } catch (err) { if (!(err instanceof S.SignalError && err.code === "token_expired")) throw err; }
      return E.jsonResponse({ ok: true });
    }
    const s = await S.unsealSignalToken(ring, r.hubSignalToken, t);
    if (s.scope !== "hub" || s.roomId !== r.roomId) throw fail(401, "invalid_signal_token");
    const proofOk = await K.verifyHubRevokeProof({
      ...r, targetDeviceHash: r.target?.deviceHash, targetGrantGeneration: r.target?.grantGeneration, now: t,
    });
    if (!proofOk || !await store.consumeOneTimeNonce(`revoke:${r.roomId}`, r.nonce, t + K.HUB_PROOF_MAX_SKEW_MS * 2, t)) {
      throw fail(401, "invalid_revoke_signature");
    }
    const res = await broker.revokeRoom(r.roomId, {
      ...(r.target ? { target: { ...r.target, expiresAt: r.target.expiresAt ?? (t + S.signalTokenTtlForEnv("production")) } } : {}),
      bumpRoomEpoch: r.bumpRoomEpoch, minRoomEpoch: r.minRoomEpoch, hubRoomEpoch: s.roomEpoch,
    }, t);
    return E.jsonResponse({ ok: true, minRoomEpoch: res.minRoomEpoch, kickedCount: res.kickedCount });
  }
  async function handleTurnCredentials(http: Request) {
    await readJson(http, S.SIGNAL_BODY_LIMIT, S.validateTurnCredentialsRequest);
    const token = bearerOf(http);
    const t = now();
    if (!token) throw fail(401, "invalid_signal_token");
    const s = await S.unsealSignalToken(ring, token, t);
    if (s.scope !== "client" || !s.deviceId) throw fail(401, "invalid_signal_token");
    if (s.env === "sandbox" && !deps.allowSandbox) throw fail(403, "sandbox_disabled");
    await checkLimit("turn_dev", s.deviceHash, 60_000);
    await checkLimit("turn_dev_hour", s.deviceHash, 3_600_000);
    const storedGuard = await store.getTurnGuardState?.(t);
    const guard = T.resolveEffectiveTurnGuardState(storedGuard, t, {
      overrideMode: deps.turnGuardOverrideMode,
      degradeGb: deps.turnBudgetDegradeGb,
      hardStopGb: deps.turnBudgetHardStopGb,
    });
    if (guard.mode === "off") throw fail(503, "turn_budget_exhausted");
    if (!deps.turnProvider) throw fail(503, "turn_unavailable");
    const generated = await deps.turnProvider.generate({ deviceHash: s.deviceHash, ttlSeconds: turnTtlSeconds, now: t });
    const normalized = S.normalizeTurnIceServers(generated);
    if (!normalized.length) throw fail(503, "turn_unavailable");
    const iat = now();
    const minServerExp = normalized.reduce((m, srv) => srv.expiresAt !== undefined ? Math.min(m, srv.expiresAt) : m, Infinity);
    const maxAllowedExp = iat + S.MAX_TURN_TTL_SECONDS * 1000;
    const expiresAt = Math.min(maxAllowedExp, Number.isFinite(minServerExp) && minServerExp > iat ? minServerExp : iat + turnTtlSeconds * 1000);
    const stamped = normalized.map(srv => ({ ...srv, expiresAt }));
    const turnTicket = await S.sealTurnTicket(ring, {
      v: 1, roomId: s.roomId, deviceId: s.deviceId, deviceHash: s.deviceHash,
      iceServers: stamped, policyMode: guard.mode, iat, exp: expiresAt,
    }, iat);
    return E.jsonResponse({ iceServers: stamped, expiresAt, turnTicket, policy: S.turnMediaPolicyForMode(guard.mode) });
  }
  async function handlePairingCreate(http: Request, ctx: SignalRequestContext) {
    const r = await readJson(http, S.SIGNAL_BODY_LIMIT, S.validatePairingSessionRequest);
    const ipHash = await E.hashClientScope(ctx.clientKey);
    await checkLimit("pairing_session_hour", ipHash, 3_600_000);
    const t = now();
    const sessionId = E.base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt = t + S.PAIRING_SESSION_TTL_MS;
    const slot = await store.acquirePairingSlot(ipHash, sessionId, maxPairing, expiresAt, t);
    if (!slot.allowed) throw fail(429, "rate_limited", slot.retryAfterMs);
    try {
      await broker.initPairingSession(sessionId, {
        sessionId, hubId: r.hubId, spkiSHA256: r.spkiSHA256, joinSecretHash: r.joinSecretHash, ipHash, createdAt: t, expiresAt,
      });
    } catch (err) {
      await store.releasePairingSlot(ipHash, sessionId, t);
      throw err;
    }
    const hubPairingToken = await S.sealPairingToken(ring, {
      v: 1, scope: "pairing_hub", sessionId, hubId: r.hubId, spkiSHA256: r.spkiSHA256, iat: t, exp: expiresAt,
    }, t);
    return pairingReply({ sessionId, hubPairingToken }, expiresAt, t);
  }
  async function handlePairingJoin(http: Request, ctx: SignalRequestContext) {
    const r = await readJson(http, S.SIGNAL_ATTEST_BODY_LIMIT, S.validatePairingJoinRequest);
    const t = await checkAttestGate(http, "pairing_join", r.challenge, r.env, ctx.clientKey);
    const { deviceHash } = await verifyProof(r, r.env, K.buildPairingAttestClientData(r));
    const out = await broker.joinPairingSession(r.sessionId, r.inviteProof, deviceHash, t);
    if (!out.ok) throw fail(PAIRING_STATUS[out.code] ?? 403, out.code);
    const iat = now();
    const clientPairingToken = await S.sealPairingToken(ring, {
      v: 1, scope: "pairing_client", sessionId: r.sessionId, hubId: out.hubId,
      spkiSHA256: out.spkiSHA256, deviceHash, env: r.env, iat, exp: out.expiresAt,
    }, iat);
    return pairingReply({ sessionId: r.sessionId, clientPairingToken }, out.expiresAt, iat);
  }
  async function authenticateWebSocketUpgrade(req: Request): Promise<R.ConnectPeerParams> {
    const route = ROUTES.get(new URL(req.url).pathname);
    if (route !== "room_ws" && route !== "pairing_ws") throw fail(404, "not_found");
    if (req.method !== "GET") throw fail(405, "method_not_allowed");
    if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") throw fail(426, "upgrade_required");
    const token = bearerOf(req);
    const t = now();
    if (!token) throw fail(401, route === "pairing_ws" ? "invalid_pairing_token" : "invalid_signal_token");
    if (route === "pairing_ws") {
      const s = await S.unsealPairingToken(ring, token, t);
      if (s.env === "sandbox" && !deps.allowSandbox) throw fail(403, "sandbox_disabled");
      return {
        kind: "pairing", role: s.scope === "pairing_hub" ? "hub" : "client", roomId: s.sessionId,
        hubId: s.hubId, spkiSHA256: s.spkiSHA256, deviceHash: s.deviceHash ?? s.hubId, grantGeneration: 1, roomEpoch: 1, clusterEpoch: 0, exp: s.exp,
      };
    }
    const s = await S.unsealSignalToken(ring, token, t);
    if (s.env === "sandbox" && !deps.allowSandbox) throw fail(403, "sandbox_disabled");
    let clusterEpoch = 0;
    let hubProofNonce: { nonce: string; expiresAt: number } | undefined;
    if (s.scope === "hub") {
      const rawEpoch = req.headers.get("x-kulo-cluster-epoch")?.trim();
      if (rawEpoch !== undefined) {
        if (!/^\d{1,15}$/.test(rawEpoch)) throw fail(400, "invalid_request");
        clusterEpoch = Number(rawEpoch);
      }
      const rawProof = req.headers.get("x-kulo-hub-proof");
      const proof = rawProof !== null ? K.parseHubWsProofHeader(rawProof) : undefined;
      if (rawProof !== null) {
        const sigOk = !!proof && !!s.roomPublicKey
          && await K.verifyHubWsProof({ roomPublicKey: s.roomPublicKey, roomId: s.roomId, clusterEpoch, ...proof, now: t });
        if (!sigOk) throw fail(401, "invalid_hub_proof");
        const nonceExp = t + K.HUB_PROOF_MAX_SKEW_MS * 2;
        if (deps.deferHubWsNonceToRoom) {
          hubProofNonce = { nonce: proof!.nonce, expiresAt: nonceExp };
        } else if (!await store.consumeOneTimeNonce(`hub-ws:${s.roomId}`, proof!.nonce, nonceExp, t)) {
          throw fail(401, "invalid_hub_proof");
        }
      } else if (deps.requireHubWsProof !== false) {
        throw fail(401, "invalid_hub_proof");
      }
    }
    return {
      kind: "room", role: s.scope, roomId: s.roomId, hubId: s.hubId, spkiSHA256: s.spkiSHA256,
      ...(s.deviceId ? { deviceId: s.deviceId } : {}), deviceHash: s.deviceHash,
      grantGeneration: s.grantGeneration, roomEpoch: s.roomEpoch, clusterEpoch, exp: s.exp,
      ...(hubProofNonce ? { hubProofNonce } : {}),
    };
  }
  async function dispatch(http: Request, route: Route, ctx: SignalRequestContext): Promise<Response> {
    if (route === "unknown") throw fail(404, "not_found");
    if (route === "room_ws" || route === "pairing_ws") {
      const peer = await authenticateWebSocketUpgrade(http);
      if (!broker.upgradeWebSocket) throw fail(503, "signal_unavailable");
      return broker.upgradeWebSocket(http, peer);
    }
    if (route === "pairing_session" && http.method === "DELETE") {
      const token = bearerOf(http);
      const t = now();
      const s = token ? await S.unsealPairingToken(ring, token, t) : undefined;
      if (s?.scope !== "pairing_hub") throw fail(401, "invalid_pairing_token");
      await broker.cancelPairingSession(s.sessionId, s.hubId, t);
      return E.jsonResponse({ ok: true });
    }
    if (http.method !== (route === "health" || route === "challenge" ? "GET" : "POST")) throw fail(405, "method_not_allowed");
    if (route === "health") return kit.healthResponse();
    if (route === "challenge") return kit.handleChallenge("challenge", ctx.clientKey);
    if (route === "signal_grant") return handleGrant(http, ctx);
    if (route === "signal_revoke") return handleRevoke(http, ctx);
    if (route === "signal_turn_credentials") return handleTurnCredentials(http);
    return route === "pairing_session" ? handlePairingCreate(http, ctx) : handlePairingJoin(http, ctx);
  }
  return {
    fetch: E.createEdgeFetch<Route, S.SignalErrorCode, SignalRequestContext>({
      routes: ROUTES, unknownRoute: "unknown", internalCode: "internal_error",
      isError: (err): err is S.SignalError => err instanceof S.SignalError, dispatch, log: deps.log,
    }),
    authenticateWebSocketUpgrade,
  };
}

// --- Environment Configuration ---
export interface SignalEnvironment {
  APPLE_TEAM_ID?: string; SIGNAL_SEAL_KEYS?: string; SIGNAL_ACTIVE_SEAL_KID?: string;
  ATTEST_MODE?: string; SIGNAL_REGISTER_SECRET?: string; ALLOW_SANDBOX_ATTEST?: string;
  REQUIRE_HUB_WS_PROOF?: string; PLAY_INTEGRITY_CERT_DIGESTS?: string;
  PLAY_INTEGRITY_PUBLIC_KEYS?: string; SIGNAL_ICE_SERVERS_JSON?: string;
  CF_TURN_KEY_ID?: string; CF_TURN_API_TOKEN?: string; CF_TURN_TTL_SECONDS?: string; CF_TURN_ENDPOINT_BASE?: string;
  CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string;
  TURN_BUDGET_DEGRADE_GB?: string; TURN_BUDGET_HARD_STOP_GB?: string; TURN_GUARD_OVERRIDE_MODE?: string;
}
function parseBoundedNumber(raw: string | undefined, fallback: number, min: number, max: number, error: string): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min || n > max) throw new TypeError(error);
  return n;
}
function parseGuardOverrideMode(raw: string | undefined): S.TurnGuardMode | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "normal" || trimmed === "text_only" || trimmed === "off") return trimmed;
  throw new TypeError("invalid_turn_guard_override_mode");
}
export async function parseSignalSettings(env: SignalEnvironment) {
  const base = await E.parseEdgeBaseAuth({
    teamId: env.APPLE_TEAM_ID, sealKeysRaw: env.SIGNAL_SEAL_KEYS, activeSealKid: env.SIGNAL_ACTIVE_SEAL_KID,
    attestMode: env.ATTEST_MODE, registerSecret: env.SIGNAL_REGISTER_SECRET, allowSandboxRaw: env.ALLOW_SANDBOX_ATTEST,
    missingError: "missing_signal_configuration", teamIdError: "invalid_apple_team_id",
  });
  const requireHubWsProof = E.parseBoolFlag(env.REQUIRE_HUB_WS_PROOF, true, "invalid_hub_ws_proof_setting");
  const playIntegrityCertDigests = K.parsePlayIntegrityCertDigests(env.PLAY_INTEGRITY_CERT_DIGESTS);
  const playIntegrityPublicKeys = K.parsePlayIntegrityPublicKeysJson(env.PLAY_INTEGRITY_PUBLIC_KEYS);
  const iceServers = S.parseIceServersJson(env.SIGNAL_ICE_SERVERS_JSON);
  const turnKeyId = env.CF_TURN_KEY_ID?.trim() || undefined;
  const turnApiToken = env.CF_TURN_API_TOKEN?.trim() || undefined;
  const turnEndpointBase = env.CF_TURN_ENDPOINT_BASE?.trim() || undefined;
  const turnTtlSeconds = Math.trunc(parseBoundedNumber(env.CF_TURN_TTL_SECONDS, S.DEFAULT_TURN_TTL_SECONDS, S.MIN_TURN_TTL_SECONDS, S.MAX_TURN_TTL_SECONDS, "invalid_turn_ttl_seconds"));
  const turnBudgetDegradeGb = parseBoundedNumber(env.TURN_BUDGET_DEGRADE_GB, S.TURN_DEGRADE_DEFAULT_GB, 1, 1_000_000, "invalid_turn_budget_thresholds");
  const turnBudgetHardStopGb = parseBoundedNumber(env.TURN_BUDGET_HARD_STOP_GB, S.TURN_HARD_STOP_DEFAULT_GB, turnBudgetDegradeGb, 1_000_000, "invalid_turn_budget_thresholds");
  const turnGuardOverrideMode = parseGuardOverrideMode(env.TURN_GUARD_OVERRIDE_MODE);
  const playDigest = env.PLAY_INTEGRITY_PUBLIC_KEYS ? E.hexEncode(await E.sha256(E.utf8Encode(env.PLAY_INTEGRITY_PUBLIC_KEYS))) : "";
  const turnTokenDigest = turnApiToken ? E.hexEncode(await E.sha256(E.utf8Encode(turnApiToken))) : "";
  const fingerprint = [
    base.teamId, base.attestMode, base.allowSandbox ? "1" : "0", requireHubWsProof ? "1" : "0",
    base.activeSealKid ?? "", base.sealDigest, base.secretDigest, playIntegrityCertDigests.join(","), playDigest,
    env.SIGNAL_ICE_SERVERS_JSON ?? "", turnKeyId ?? "", turnTokenDigest, turnEndpointBase ?? "",
    String(turnTtlSeconds), String(turnBudgetDegradeGb), String(turnBudgetHardStopGb), turnGuardOverrideMode ?? "",
  ].join("\0");
  return {
    ...base, fingerprint, requireHubWsProof, playIntegrityCertDigests, playIntegrityPublicKeys, iceServers,
    turnKeyId, turnApiToken, turnEndpointBase, turnTtlSeconds, turnBudgetDegradeGb, turnBudgetHardStopGb, turnGuardOverrideMode,
  } as const;
}
export type ParsedSignalSettings = Awaited<ReturnType<typeof parseSignalSettings>>;
export async function createConfiguredSignalHandler(
  env: SignalEnvironment, authStore: SignalAuthStateStore, roomBroker: SignalRoomBroker,
  overrides: Partial<Pick<SignalHandlerDeps, "now" | "trustedRoots" | "rateLimits" | "decodePlayIntegrityToken" | "log" | "turnProvider">> = {},
) {
  const settings = await parseSignalSettings(env);
  const sealKeys = await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const turnProvider = overrides.turnProvider ?? (settings.turnKeyId && settings.turnApiToken
    ? T.createCloudflareTurnProvider({ keyId: settings.turnKeyId, apiToken: settings.turnApiToken, endpointBase: settings.turnEndpointBase })
    : undefined);
  return { handler: createSignalHandler({ ...settings, sealKeys, authStore, roomBroker, turnProvider, ...overrides }), sealKeys, settings };
}
