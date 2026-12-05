// SPDX-License-Identifier: Apache-2.0
import {
  base64UrlEncode, BaseInMemoryAttestStore, checkStateTime, completeAppleAttestFlow,
  createEdgeFetch, evaluateAssertionCounter, evaluateRateWindow, ExpiringEntries, hashClientScope,
  hexEncode, issueEdgeChallengeResponse, jsonResponse, parseBoolFlag, parseEdgeBaseAuth,
  parseSealKeyRing, projectAttestRecord, sha256, utf8Encode, verifyRegisterSecretHeader,
  type AdvanceAssertionResult, type BaseAssertionCounterUpdate, type BaseAttestKeyRecord,
  type BaseAttestStateStore, type IssuedChallenge, type RateLimitResult, type RateWindow,
  type SaveAttestResult, type SealKeyRing, type WebCryptoKey,
} from "@kulo/edge-core";
import {
  buildPairingAttestClientData, buildSignalAttestClientData, HUB_PROOF_MAX_SKEW_MS,
  parseHubWsProofHeader, parsePlayIntegrityCertDigests, parsePlayIntegrityPublicKeysJson,
  verifyHubGrantVoucher, verifyHubRevokeProof, verifyHubWsProof, verifyPlayIntegrityToken,
  type PlayIntegrityJwk, type PlayIntegrityPayload,
} from "./crypto.js";
import type {
  ConnectPeerParams, PairingJoinOutcome, PersistedPairingSession, RoomRevokeCommand, RoomRevokeResult,
} from "./room-engine.js";
import {
  DEFAULT_ICE_SERVERS, deriveSignalDeviceHash, PAIRING_SESSION_TTL_MS, parseIceServersJson,
  readSignalJson, resolveIceConfig, sealPairingToken, sealSignalToken, SIGNAL_ATTEST_BODY_LIMIT,
  SIGNAL_BODY_LIMIT, SignalError, signalTokenTtlForEnv, unsealPairingToken, unsealSignalToken,
  validatePairingJoinRequest, validatePairingSessionRequest, validateSignalGrantRequest,
  validateSignalRevokeRequest,
  type HardwareAttestationProof, type SignalBundleId, type SignalEnv, type SignalErrorCode,
  type SignalIceServer, type SignalPlatform, type SignalValidation,
} from "./schema.js";

// --- Auth State Store & Pairing Concurrency Slots ---

export {
  checkStateTime, evaluateAssertionCounter, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type IssuedChallenge, type RateLimitResult, type RateWindow, type SaveAttestResult,
};
export type SignalAttestKeyRecord = BaseAttestKeyRecord<SignalEnv, SignalPlatform, SignalBundleId>;
export type AssertionCounterUpdate = BaseAssertionCounterUpdate<SignalEnv, SignalPlatform, SignalBundleId>;
export interface PairingSlotEntry { sessionId: string; expiresAt: number }

export interface SignalAuthStateStore extends BaseAttestStateStore<SignalEnv, SignalPlatform, SignalBundleId> {
  consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean>;
  nextDeviceGrantGeneration(keyId: string, env: SignalEnv, platform: SignalPlatform, bundleId: SignalBundleId, now: number): Promise<number>;
  acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult>;
  releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void>;
}

export function evaluatePairingSlots(
  previous: readonly PairingSlotEntry[] | undefined,
  sessionId: string, maxConcurrent: number, expiresAt: number, now: number,
): { result: RateLimitResult; next?: PairingSlotEntry[] } {
  checkStateTime(now); checkStateTime(expiresAt);
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError("invalid_pairing_concurrency");
  const live = (previous ?? []).filter(e => e.expiresAt > now && e.sessionId !== sessionId);
  if (live.length >= maxConcurrent) {
    const earliest = live.reduce((min, item) => Math.min(min, item.expiresAt), Infinity);
    return { result: { allowed: false, remaining: 0, retryAfterMs: Math.max(1, earliest - now) } };
  }
  const next = [...live, { sessionId, expiresAt }];
  return { result: { allowed: true, remaining: maxConcurrent - next.length }, next };
}

export class InMemorySignalAuthStateStore
  extends BaseInMemoryAttestStore<SignalEnv, SignalPlatform, SignalBundleId>
  implements SignalAuthStateStore {
  readonly #nonces: ExpiringEntries<{ expiresAt: number }>;
  readonly #pairingSlots: ExpiringEntries<{ expiresAt: number; entries: PairingSlotEntry[] }>;

  constructor(maxEntries = 10_000) {
    super(maxEntries);
    this.#nonces = new ExpiringEntries(maxEntries);
    this.#pairingSlots = new ExpiringEntries(maxEntries);
  }

  async consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    checkStateTime(now); checkStateTime(expiresAt);
    if (expiresAt <= now) return false;
    const key = `${namespace}:${nonce}`;
    if (this.#nonces.get(key, now)) return false;
    if (!this.#nonces.put(key, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
    return true;
  }

  async nextDeviceGrantGeneration(keyId: string, env: SignalEnv, platform: SignalPlatform, bundleId: SignalBundleId, now: number): Promise<number> {
    checkStateTime(now);
    const existing = this.keys.get(keyId);
    if (!existing) {
      if (this.keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
      this.keys.set(keyId, { keyId, spkiB64Url: "", rpIdHashHex: "", env, platform, bundleId, lastSignCount: 0, grantGeneration: 1 });
      return 1;
    }
    if (existing.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
    return ++existing.grantGeneration;
  }

  async acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult> {
    checkStateTime(now);
    const { result, next } = evaluatePairingSlots(this.#pairingSlots.get(ipHash, now)?.entries, sessionId, maxConcurrent, expiresAt, now);
    if (next) {
      const maxExp = next.reduce((m, item) => Math.max(m, item.expiresAt), expiresAt);
      if (!this.#pairingSlots.put(ipHash, { expiresAt: maxExp, entries: next }, now)) {
        return { allowed: false, remaining: 0, retryAfterMs: this.#pairingSlots.retryAfter(now) };
      }
    }
    return result;
  }

  async releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    checkStateTime(now);
    const existing = this.#pairingSlots.get(ipHash, now);
    if (!existing) return;
    const rem = existing.entries.filter(item => item.expiresAt > now && item.sessionId !== sessionId);
    if (!rem.length) { this.#pairingSlots.delete(ipHash); return; }
    this.#pairingSlots.put(ipHash, { expiresAt: rem.reduce((m, item) => Math.max(m, item.expiresAt), now + 1), entries: rem }, now);
  }
}

// --- Signal HTTP & Edge Pre-Auth Handler ---

type Route =
  | "health" | "challenge" | "signal_grant" | "signal_revoke"
  | "pairing_session" | "pairing_join" | "room_ws" | "pairing_ws" | "unknown";

const ROUTES: ReadonlyMap<string, Route> = new Map([
  ["/healthz", "health"], ["/v1/challenge", "challenge"], ["/v1/signal/grant", "signal_grant"],
  ["/v1/signal/revoke", "signal_revoke"], ["/v1/pairing/session", "pairing_session"],
  ["/v1/pairing/join", "pairing_join"], ["/v1/room/ws", "room_ws"], ["/v1/pairing/ws", "pairing_ws"],
]);

export type SignalRateBucket = "challenge" | "grant" | "revoke" | "pairing_session_hour" | "pairing_join";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const DEFAULT_LIMITS: Record<SignalRateBucket, number> = {
  challenge: 60, grant: 60, revoke: 60, pairing_session_hour: 10, pairing_join: 30,
};

export interface SignalRoomBroker {
  initPairingSession(sessionId: string, session: Omit<PersistedPairingSession, "clientJoined">): Promise<void>;
  joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<PairingJoinOutcome>;
  cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean>;
  revokeRoom(roomId: string, command: RoomRevokeCommand, now: number): Promise<RoomRevokeResult>;
  upgradeWebSocket?(request: Request, peer: ConnectPeerParams): Promise<Response>;
}
export interface SignalRequestContext { clientKey?: string }
export interface SignalLogEvent { event: Route; status: number; code?: SignalErrorCode }
export interface SignalHandlerDeps {
  teamId: string; sealKeys: SealKeyRing; authStore: SignalAuthStateStore; roomBroker: SignalRoomBroker;
  attestMode?: "strict" | "secret"; registerSecret?: string; allowSandbox?: boolean; requireHubWsProof?: boolean;
  trustedRoots?: readonly Uint8Array[]; playIntegrityCertDigests?: readonly string[];
  playIntegrityPublicKeys?: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[];
  decodePlayIntegrityToken?: (token: string) => Promise<PlayIntegrityPayload>;
  iceServers?: readonly SignalIceServer[]; now?: () => number; challengeTtlMs?: number;
  maxVoucherTtlMs?: number; maxConcurrentPairingPerIp?: number;
  rateLimits?: Partial<Record<SignalRateBucket, number>>; log?: (event: SignalLogEvent) => void;
}
export interface SignalHandlerBundle {
  fetch(request: Request, ctx?: SignalRequestContext): Promise<Response>;
  authenticateWebSocketUpgrade(request: Request): Promise<ConnectPeerParams>;
}

function validated<T>(result: SignalValidation<T>): T {
  if (result.ok) return result.value;
  if ((result.error.path[0] === "clientSignalToken" || result.error.path[0] === "hubSignalToken")
    && result.error.code !== "missing_field") throw new SignalError(401, "invalid_signal_token");
  throw new SignalError(400, "invalid_request");
}

const extractBearer = (req: Request): string | undefined =>
  /^Bearer\s+([^\s]+)$/.exec((req.headers.get("authorization") ?? "").trim())?.[1];

export function createSignalHandler(deps: SignalHandlerDeps): SignalHandlerBundle {
  const { authStore, roomBroker, teamId, sealKeys } = deps;
  const now = deps.now ?? Date.now;
  const mode = deps.attestMode ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  if (mode === "secret" && !deps.registerSecret) throw new TypeError("missing_register_secret");
  const secretHash = mode === "secret" ? sha256(utf8Encode(deps.registerSecret!)) : undefined;
  const challengeTtl = deps.challengeTtlMs ?? 5 * 60_000;
  const maxConcurrentPairing = deps.maxConcurrentPairingPerIp ?? 2;
  const limits = { ...DEFAULT_LIMITS, ...deps.rateLimits };
  const iceServers = deps.iceServers ?? DEFAULT_ICE_SERVERS;
  if (![challengeTtl, maxConcurrentPairing, ...Object.values(limits)].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("invalid_signal_limits");
  }

  async function checkLimit(bucket: SignalRateBucket, subject: string, windowMs = MINUTE_MS): Promise<void> {
    const res = await authStore.checkRateLimit(`${bucket}:${subject}`, limits[bucket], windowMs, now());
    if (!res.allowed) throw new SignalError(429, "rate_limited", res.retryAfterMs);
  }

  async function checkPreconditions(http: Request, bucket: "grant" | "pairing_join", challenge: string, env: SignalEnv, ctx: SignalRequestContext): Promise<number> {
    await checkLimit(bucket, await hashClientScope(ctx.clientKey));
    await verifyRegisterSecretHeader(http, "X-Kulo-Signal-Register-Secret", secretHash, () => new SignalError(401, "invalid_register_secret"));
    const t = now();
    if (!await authStore.consumeChallenge(challenge, t)) throw new SignalError(401, "invalid_challenge");
    if (env === "sandbox" && !deps.allowSandbox) throw new SignalError(403, "sandbox_disabled");
    return t;
  }

  async function verifyHardwareProof(proof: HardwareAttestationProof, env: SignalEnv, clientData: Uint8Array) {
    const t = now();
    const deviceHash = await deriveSignalDeviceHash(proof.attestPlatform, proof.keyId);
    if (proof.attestPlatform === "apple_app_attest") {
      const grantGeneration = await completeAppleAttestFlow({
        mode, teamId, now: t, allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots, store: authStore,
        keyId: proof.keyId, env, platform: proof.platform, bundleId: proof.bundleId, clientData,
        attestationObject: proof.attestationObject, assertion: proof.assertion,
        fail: (status, code) => new SignalError(status, code),
      });
      return { deviceHash, grantGeneration };
    }
    if (mode === "strict") {
      try {
        await verifyPlayIntegrityToken(proof.integrityToken, {
          expectedPackageName: proof.bundleId, allowedCertDigests: deps.playIntegrityCertDigests ?? [],
          clientData, now: t, publicKeys: deps.playIntegrityPublicKeys, decodeToken: deps.decodePlayIntegrityToken,
        });
      } catch { throw new SignalError(401, "invalid_play_integrity"); }
    }
    const grantGeneration = await authStore.nextDeviceGrantGeneration(proof.keyId, env, proof.platform, proof.bundleId, t);
    return { deviceHash, grantGeneration };
  }

  async function handleGrant(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validateSignalGrantRequest(await readSignalJson(http, SIGNAL_ATTEST_BODY_LIMIT)));
    const t = await checkPreconditions(http, "grant", req.challenge, req.env, ctx);
    if (!await verifyHubGrantVoucher({ ...req, now: t, maxVoucherTtlMs: deps.maxVoucherTtlMs })) throw new SignalError(401, "invalid_voucher");
    const { deviceHash, grantGeneration } = await verifyHardwareProof(req, req.env, buildSignalAttestClientData(req));
    const iat = now();
    const exp = iat + signalTokenTtlForEnv(req.env);
    const base = {
      v: 1 as const, roomId: req.roomId, hubId: req.hubId, deviceHash, spkiSHA256: req.spkiSHA256,
      roomEpoch: req.roomEpoch, grantGeneration, env: req.env, platform: req.platform, iat, exp,
    };
    const clientSignalToken = await sealSignalToken(sealKeys, { ...base, scope: "client", deviceId: req.deviceId }, iat);
    const hubSignalToken = req.includeHubToken === false ? undefined
      : await sealSignalToken(sealKeys, { ...base, scope: "hub", roomPublicKey: req.roomPublicKey }, iat);
    return jsonResponse({
      clientSignalToken, ...(hubSignalToken ? { hubSignalToken } : {}),
      roomId: req.roomId, roomEpoch: req.roomEpoch, expiresAt: exp, grantGeneration,
    });
  }

  async function handleRevoke(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validateSignalRevokeRequest(await readSignalJson(http, SIGNAL_BODY_LIMIT)));
    await checkLimit("revoke", await hashClientScope(ctx.clientKey));
    const t = now();
    if ("clientSignalToken" in req) {
      try {
        const sealed = await unsealSignalToken(sealKeys, req.clientSignalToken, t);
        if (sealed.scope !== "client") throw new SignalError(401, "invalid_signal_token");
        await roomBroker.revokeRoom(sealed.roomId, {
          target: { deviceHash: sealed.deviceHash, grantGeneration: sealed.grantGeneration, expiresAt: sealed.exp },
        }, t);
      } catch (err) { if (!(err instanceof SignalError && err.code === "token_expired")) throw err; }
      return jsonResponse({ ok: true });
    }
    const sealed = await unsealSignalToken(sealKeys, req.hubSignalToken, t);
    if (sealed.scope !== "hub" || sealed.roomId !== req.roomId) throw new SignalError(401, "invalid_signal_token");
    const proofOk = await verifyHubRevokeProof({
      roomPublicKey: req.roomPublicKey, roomId: req.roomId, targetDeviceHash: req.target?.deviceHash,
      targetGrantGeneration: req.target?.grantGeneration, bumpRoomEpoch: req.bumpRoomEpoch,
      minRoomEpoch: req.minRoomEpoch, ts: req.ts, nonce: req.nonce, signature: req.signature, now: t,
    });
    if (!proofOk || !await authStore.consumeOneTimeNonce(`revoke:${req.roomId}`, req.nonce, t + HUB_PROOF_MAX_SKEW_MS * 2, t)) {
      throw new SignalError(401, "invalid_revoke_signature");
    }
    const result = await roomBroker.revokeRoom(req.roomId, {
      ...(req.target ? { target: { ...req.target, expiresAt: req.target.expiresAt ?? (t + signalTokenTtlForEnv("production")) } } : {}),
      bumpRoomEpoch: req.bumpRoomEpoch, minRoomEpoch: req.minRoomEpoch, hubRoomEpoch: sealed.roomEpoch,
    }, t);
    return jsonResponse({ ok: true, minRoomEpoch: result.minRoomEpoch, kickedCount: result.kickedCount });
  }

  async function handlePairingCreate(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validatePairingSessionRequest(await readSignalJson(http, SIGNAL_BODY_LIMIT)));
    const ipHash = await hashClientScope(ctx.clientKey);
    await checkLimit("pairing_session_hour", ipHash, HOUR_MS);
    const t = now();
    const sessionId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt = t + PAIRING_SESSION_TTL_MS;
    const slot = await authStore.acquirePairingSlot(ipHash, sessionId, maxConcurrentPairing, expiresAt, t);
    if (!slot.allowed) throw new SignalError(429, "rate_limited", slot.retryAfterMs);
    try {
      await roomBroker.initPairingSession(sessionId, {
        sessionId, hubId: req.hubId, spkiSHA256: req.spkiSHA256, joinSecretHash: req.joinSecretHash, ipHash, createdAt: t, expiresAt,
      });
    } catch (err) { await authStore.releasePairingSlot(ipHash, sessionId, t); throw err; }
    const hubPairingToken = await sealPairingToken(sealKeys, {
      v: 1, scope: "pairing_hub", sessionId, hubId: req.hubId, spkiSHA256: req.spkiSHA256, iat: t, exp: expiresAt,
    }, t);
    const ice = resolveIceConfig(iceServers, t);
    return jsonResponse({ sessionId, hubPairingToken, expiresAt, iceServers: ice.iceServers, ...(ice.expiresAt !== undefined ? { iceExpiresAt: ice.expiresAt } : {}) });
  }

  async function handlePairingJoin(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validatePairingJoinRequest(await readSignalJson(http, SIGNAL_ATTEST_BODY_LIMIT)));
    const t = await checkPreconditions(http, "pairing_join", req.challenge, req.env, ctx);
    const { deviceHash } = await verifyHardwareProof(req, req.env, buildPairingAttestClientData(req));
    const out = await roomBroker.joinPairingSession(req.sessionId, req.inviteProof, deviceHash, t);
    if (!out.ok) {
      throw new SignalError(out.code === "pairing_session_not_found" ? 404
        : out.code === "pairing_session_expired" ? 410 : out.code === "pairing_slot_taken" ? 409 : 403, out.code);
    }
    const iat = now();
    const clientPairingToken = await sealPairingToken(sealKeys, {
      v: 1, scope: "pairing_client", sessionId: req.sessionId, hubId: out.hubId,
      spkiSHA256: out.spkiSHA256, deviceHash, env: req.env, iat, exp: out.expiresAt,
    }, iat);
    const ice = resolveIceConfig(iceServers, iat);
    return jsonResponse({ sessionId: req.sessionId, clientPairingToken, expiresAt: out.expiresAt, iceServers: ice.iceServers, ...(ice.expiresAt !== undefined ? { iceExpiresAt: ice.expiresAt } : {}) });
  }

  async function authenticateWebSocketUpgrade(request: Request): Promise<ConnectPeerParams> {
    const route = ROUTES.get(new URL(request.url).pathname);
    if (route !== "room_ws" && route !== "pairing_ws") throw new SignalError(404, "not_found");
    if (request.method !== "GET") throw new SignalError(405, "method_not_allowed");
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") throw new SignalError(426, "upgrade_required");
    const token = extractBearer(request);
    const t = now();
    if (route === "room_ws") {
      if (!token) throw new SignalError(401, "invalid_signal_token");
      const sealed = await unsealSignalToken(sealKeys, token, t);
      if (sealed.env === "sandbox" && !deps.allowSandbox) throw new SignalError(403, "sandbox_disabled");
      let clusterEpoch = 0;
      if (sealed.scope === "hub") {
        const rawEpoch = request.headers.get("x-kulo-cluster-epoch");
        if (rawEpoch !== null) {
          if (!/^\d{1,15}$/.test(rawEpoch.trim())) throw new SignalError(400, "invalid_request");
          clusterEpoch = Number(rawEpoch.trim());
          if (!Number.isSafeInteger(clusterEpoch) || clusterEpoch < 0) throw new SignalError(400, "invalid_request");
        }
        const rawProof = request.headers.get("x-kulo-hub-proof");
        if (rawProof !== null) {
          const proof = parseHubWsProofHeader(rawProof);
          if (!proof || !sealed.roomPublicKey || !await verifyHubWsProof({
            roomPublicKey: sealed.roomPublicKey, roomId: sealed.roomId, clusterEpoch, ...proof, now: t,
          })) throw new SignalError(401, "invalid_hub_proof");
        } else if (deps.requireHubWsProof) throw new SignalError(401, "invalid_hub_proof");
      }
      return {
        kind: "room", role: sealed.scope, roomId: sealed.roomId, hubId: sealed.hubId, spkiSHA256: sealed.spkiSHA256,
        ...(sealed.deviceId ? { deviceId: sealed.deviceId } : {}), deviceHash: sealed.deviceHash,
        grantGeneration: sealed.grantGeneration, roomEpoch: sealed.roomEpoch, clusterEpoch, exp: sealed.exp,
      };
    }
    if (!token) throw new SignalError(401, "invalid_pairing_token");
    const sealed = await unsealPairingToken(sealKeys, token, t);
    if (sealed.env === "sandbox" && !deps.allowSandbox) throw new SignalError(403, "sandbox_disabled");
    return {
      kind: "pairing", role: sealed.scope === "pairing_hub" ? "hub" : "client", roomId: sealed.sessionId,
      hubId: sealed.hubId, spkiSHA256: sealed.spkiSHA256, deviceHash: sealed.deviceHash ?? sealed.hubId,
      grantGeneration: 1, roomEpoch: 1, clusterEpoch: 0, exp: sealed.exp,
    };
  }

  async function dispatch(http: Request, route: Route, ctx: SignalRequestContext): Promise<Response> {
    if (route === "unknown") throw new SignalError(404, "not_found");
    if (route === "room_ws" || route === "pairing_ws") {
      const peer = await authenticateWebSocketUpgrade(http);
      if (!roomBroker.upgradeWebSocket) throw new SignalError(503, "signal_unavailable");
      return roomBroker.upgradeWebSocket(http, peer);
    }
    if (route === "pairing_session" && http.method === "DELETE") {
      const token = extractBearer(http);
      if (!token) throw new SignalError(401, "invalid_pairing_token");
      const t = now();
      const sealed = await unsealPairingToken(sealKeys, token, t);
      if (sealed.scope !== "pairing_hub") throw new SignalError(401, "invalid_pairing_token");
      await roomBroker.cancelPairingSession(sealed.sessionId, sealed.hubId, t);
      return jsonResponse({ ok: true });
    }
    if (http.method !== (route === "health" || route === "challenge" ? "GET" : "POST")) throw new SignalError(405, "method_not_allowed");
    if (route === "health") return jsonResponse({ ok: true, attestMode: mode, ready: true });
    if (route === "challenge") {
      await checkLimit("challenge", await hashClientScope(ctx.clientKey));
      return issueEdgeChallengeResponse(authStore, now, challengeTtl);
    }
    if (route === "signal_grant") return handleGrant(http, ctx);
    if (route === "signal_revoke") return handleRevoke(http, ctx);
    if (route === "pairing_session") return handlePairingCreate(http, ctx);
    return handlePairingJoin(http, ctx);
  }

  const run = createEdgeFetch<Route, SignalErrorCode, SignalRequestContext>({
    routes: ROUTES, unknownRoute: "unknown", internalCode: "internal_error",
    isError: (err): err is SignalError => err instanceof SignalError, dispatch, log: deps.log,
  });
  return { fetch: (request: Request, ctx: SignalRequestContext = {}) => run(request, ctx), authenticateWebSocketUpgrade };
}

// --- Environment Configuration ---

export interface SignalEnvironment {
  APPLE_TEAM_ID?: string; SIGNAL_SEAL_KEYS?: string; SIGNAL_ACTIVE_SEAL_KID?: string;
  ATTEST_MODE?: string; SIGNAL_REGISTER_SECRET?: string; ALLOW_SANDBOX_ATTEST?: string;
  REQUIRE_HUB_WS_PROOF?: string; PLAY_INTEGRITY_CERT_DIGESTS?: string;
  PLAY_INTEGRITY_PUBLIC_KEYS?: string; SIGNAL_ICE_SERVERS_JSON?: string;
}
export interface ParsedSignalSettings {
  readonly fingerprint: string; readonly teamId: string; readonly sealKeysRaw: string; readonly activeSealKid?: string;
  readonly attestMode: "strict" | "secret"; readonly registerSecret?: string; readonly allowSandbox: boolean;
  readonly requireHubWsProof: boolean; readonly playIntegrityCertDigests: readonly string[];
  readonly playIntegrityPublicKeys: readonly PlayIntegrityJwk[]; readonly iceServers: readonly SignalIceServer[];
}

export async function parseSignalSettings(env: SignalEnvironment): Promise<ParsedSignalSettings> {
  const base = await parseEdgeBaseAuth({
    teamId: env.APPLE_TEAM_ID, sealKeysRaw: env.SIGNAL_SEAL_KEYS, activeSealKid: env.SIGNAL_ACTIVE_SEAL_KID,
    attestMode: env.ATTEST_MODE, registerSecret: env.SIGNAL_REGISTER_SECRET, allowSandboxRaw: env.ALLOW_SANDBOX_ATTEST,
    missingError: "missing_signal_configuration", teamIdError: "invalid_apple_team_id",
  });
  const requireHubWsProof = parseBoolFlag(env.REQUIRE_HUB_WS_PROOF, false, "invalid_hub_ws_proof_setting");
  const playIntegrityCertDigests = parsePlayIntegrityCertDigests(env.PLAY_INTEGRITY_CERT_DIGESTS);
  const playIntegrityPublicKeys = parsePlayIntegrityPublicKeysJson(env.PLAY_INTEGRITY_PUBLIC_KEYS);
  const iceServers = parseIceServersJson(env.SIGNAL_ICE_SERVERS_JSON);
  const playDigest = env.PLAY_INTEGRITY_PUBLIC_KEYS ? hexEncode(await sha256(utf8Encode(env.PLAY_INTEGRITY_PUBLIC_KEYS))) : "";
  const fingerprint = [
    base.teamId, base.attestMode, base.allowSandbox ? "1" : "0", requireHubWsProof ? "1" : "0",
    base.activeSealKid ?? "", base.sealDigest, base.secretDigest,
    playIntegrityCertDigests.join(","), playDigest, env.SIGNAL_ICE_SERVERS_JSON ?? "",
  ].join("\0");
  return { ...base, fingerprint, requireHubWsProof, playIntegrityCertDigests, playIntegrityPublicKeys, iceServers };
}

export async function createConfiguredSignalHandler(
  env: SignalEnvironment, authStore: SignalAuthStateStore, roomBroker: SignalRoomBroker,
  overrides: Partial<Pick<SignalHandlerDeps, "now" | "trustedRoots" | "rateLimits" | "decodePlayIntegrityToken" | "log">> = {},
): Promise<{ handler: SignalHandlerBundle; sealKeys: SealKeyRing; settings: ParsedSignalSettings }> {
  const settings = await parseSignalSettings(env);
  const sealKeys = await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  return { handler: createSignalHandler({ ...settings, sealKeys, authStore, roomBroker, ...overrides }), sealKeys, settings };
}
