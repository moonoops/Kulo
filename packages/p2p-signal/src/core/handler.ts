// SPDX-License-Identifier: Apache-2.0
import { verifySignalAppAttestAssertion, verifySignalAppAttestAttestation, buildPairingAttestClientData, buildSignalAttestClientData } from "./app-attest.js";
import { base64UrlEncode, constantTimeEqual, hexEncode, sha256, utf8Encode, type WebCryptoKey } from "./base64.js";
import { SignalError, type SignalErrorCode } from "./errors.js";
import { readSignalJson, SIGNAL_ATTEST_BODY_LIMIT, SIGNAL_BODY_LIMIT } from "./http.js";
import { DEFAULT_ICE_SERVERS, resolveIceConfig, type SignalIceServer } from "./ice-config.js";
import { verifyPlayIntegrityToken, type PlayIntegrityJwk, type PlayIntegrityPayload } from "./play-integrity.js";
import {
  HUB_PROOF_MAX_SKEW_MS, parseHubWsProofHeader, verifyHubGrantVoucher, verifyHubRevokeProof, verifyHubWsProof,
} from "./room-crypto.js";
import type {
  ConnectPeerParams, PairingJoinOutcome, PersistedPairingSession, RoomRevokeCommand, RoomRevokeResult,
} from "./room-engine.js";
import {
  validatePairingJoinRequest, validatePairingSessionRequest, validateSignalGrantRequest,
  validateSignalRevokeRequest, type HardwareAttestationProof, type SignalEnv, type SignalValidation,
} from "./schema.js";
import {
  deriveSignalDeviceHash, PAIRING_SESSION_TTL_MS, sealPairingToken, sealSignalToken,
  signalTokenTtlForEnv, unsealPairingToken, unsealSignalToken, type SealKeyRing,
} from "./sealed-token.js";
import type { SignalAttestKeyRecord, SignalAuthStateStore } from "./state-store.js";

type Route =
  | "health"
  | "challenge"
  | "signal_grant"
  | "signal_revoke"
  | "pairing_session"
  | "pairing_join"
  | "room_ws"
  | "pairing_ws"
  | "unknown";

const routes: ReadonlyMap<string, Route> = new Map([
  ["/healthz", "health"],
  ["/v1/challenge", "challenge"],
  ["/v1/signal/grant", "signal_grant"],
  ["/v1/signal/revoke", "signal_revoke"],
  ["/v1/pairing/session", "pairing_session"],
  ["/v1/pairing/join", "pairing_join"],
  ["/v1/room/ws", "room_ws"],
  ["/v1/pairing/ws", "pairing_ws"],
]);

export type SignalRateBucket = "challenge" | "grant" | "revoke" | "pairing_session_hour" | "pairing_join";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * 60_000;

const defaultLimits: Record<SignalRateBucket, number> = {
  challenge: 60,
  grant: 60,
  revoke: 60,
  pairing_session_hour: 10,
  pairing_join: 30,
};

export interface SignalRoomBroker {
  initPairingSession(sessionId: string, session: Omit<PersistedPairingSession, "clientJoined">): Promise<void>;
  joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<PairingJoinOutcome>;
  cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean>;
  revokeRoom(roomId: string, command: RoomRevokeCommand, now: number): Promise<RoomRevokeResult>;
  upgradeWebSocket?(request: Request, peer: ConnectPeerParams): Promise<Response>;
}

export interface SignalRequestContext {
  clientKey?: string;
}

export interface SignalLogEvent {
  event: Route;
  status: number;
  code?: SignalErrorCode;
}

export interface SignalHandlerDeps {
  teamId: string;
  sealKeys: SealKeyRing;
  authStore: SignalAuthStateStore;
  roomBroker: SignalRoomBroker;
  attestMode?: "strict" | "secret";
  registerSecret?: string;
  allowSandbox?: boolean;
  requireHubWsProof?: boolean;
  trustedRoots?: readonly Uint8Array[];
  playIntegrityCertDigests?: readonly string[];
  playIntegrityPublicKeys?: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[];
  decodePlayIntegrityToken?: (token: string) => Promise<PlayIntegrityPayload>;
  iceServers?: readonly SignalIceServer[];
  now?: () => number;
  challengeTtlMs?: number;
  maxVoucherTtlMs?: number;
  maxConcurrentPairingPerIp?: number;
  rateLimits?: Partial<Record<SignalRateBucket, number>>;
  log?: (event: SignalLogEvent) => void;
}

function validated<T>(result: SignalValidation<T>): T {
  if (result.ok) return result.value;
  if (result.error.path[0] === "clientSignalToken" || result.error.path[0] === "hubSignalToken") {
    if (result.error.code !== "missing_field") throw new SignalError(401, "invalid_signal_token");
  }
  throw new SignalError(400, "invalid_request");
}

function json(body: object, status = 200, retryAfterMs?: number): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  return Response.json(body, { status, headers });
}

function extractBearerToken(request: Request): string | undefined {
  const auth = request.headers.get("authorization");
  if (!auth) return undefined;
  const match = /^Bearer\s+([^\s]+)$/.exec(auth.trim());
  return match?.[1];
}

export interface SignalHandlerBundle {
  fetch(request: Request, ctx?: SignalRequestContext): Promise<Response>;
  authenticateWebSocketUpgrade(request: Request): Promise<ConnectPeerParams>;
}

export function createSignalHandler(deps: SignalHandlerDeps): SignalHandlerBundle {
  const { authStore, roomBroker, teamId, sealKeys } = deps;
  const now = deps.now ?? Date.now;
  const mode = deps.attestMode ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  if (mode === "secret" && !deps.registerSecret) throw new TypeError("missing_register_secret");
  const secretHash = mode === "secret" ? sha256(utf8Encode(deps.registerSecret!)) : undefined;
  const challengeTtl = deps.challengeTtlMs ?? 5 * 60_000;
  const maxConcurrentPairing = deps.maxConcurrentPairingPerIp ?? 2;
  const limits = { ...defaultLimits, ...deps.rateLimits };
  const iceServers = deps.iceServers ?? DEFAULT_ICE_SERVERS;
  if (![challengeTtl, maxConcurrentPairing, ...Object.values(limits)].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("invalid_signal_limits");
  }

  async function clientScope(ctx: SignalRequestContext): Promise<string> {
    return ctx.clientKey ? hexEncode(await sha256(utf8Encode(ctx.clientKey))) : "unidentified";
  }

  async function checkLimit(bucket: SignalRateBucket, subject: string, windowMs = MINUTE_MS): Promise<void> {
    const result = await authStore.checkRateLimit(`${bucket}:${subject}`, limits[bucket], windowMs, now());
    if (!result.allowed) throw new SignalError(429, "rate_limited", result.retryAfterMs);
  }

  async function checkRegisterSecret(http: Request): Promise<void> {
    if (!secretHash) return;
    const header = http.headers.get("X-Kulo-Signal-Register-Secret") ?? "";
    if (!constantTimeEqual(await sha256(utf8Encode(header)), await secretHash)) {
      throw new SignalError(401, "invalid_register_secret");
    }
  }

  async function verifyHardwareProof(
    proof: HardwareAttestationProof,
    env: SignalEnv,
    clientData: Uint8Array,
  ): Promise<{ deviceHash: string; grantGeneration: number }> {
    const currentNow = now();
    if (proof.attestPlatform === "apple_app_attest") {
      const deviceHash = await deriveSignalDeviceHash("apple_app_attest", proof.keyId);
      if (proof.attestationObject !== undefined) {
        let record: SignalAttestKeyRecord;
        if (mode === "secret") {
          const rpIdHashHex = hexEncode(await sha256(utf8Encode(`${teamId}.${proof.bundleId}`)));
          record = {
            keyId: proof.keyId, spkiB64Url: "", rpIdHashHex, env,
            platform: proof.platform, bundleId: proof.bundleId, lastSignCount: 0, grantGeneration: 1,
          };
        } else {
          try {
            const verified = await verifySignalAppAttestAttestation({
              keyId: proof.keyId, env, platform: proof.platform, bundleId: proof.bundleId,
              attestationObject: proof.attestationObject, clientData,
            }, { teamId, now: currentNow, allowSandbox: deps.allowSandbox, trustedRoots: deps.trustedRoots });
            record = { ...verified, lastSignCount: 0, grantGeneration: 1 };
          } catch {
            throw new SignalError(401, "invalid_attestation");
          }
        }
        const saved = await authStore.saveAttestRecord(record);
        if (!saved.ok) throw new SignalError(409, saved.code);
        return { deviceHash, grantGeneration: 1 };
      }

      const existing = await authStore.getAttestRecord(proof.keyId);
      if (!existing) throw new SignalError(401, "unknown_key");
      const expectedRpIdHash = hexEncode(await sha256(utf8Encode(`${teamId}.${proof.bundleId}`)));
      let nextSignCount = existing.lastSignCount + 1;
      if (mode === "strict") {
        if (!existing.spkiB64Url) throw new SignalError(401, "invalid_assertion");
        try {
          nextSignCount = await verifySignalAppAttestAssertion({
            keyId: proof.keyId, env, platform: proof.platform, bundleId: proof.bundleId,
            assertion: proof.assertion!, clientData,
          }, existing, { teamId });
        } catch (error) {
          if (error instanceof Error && error.message === "stale_assertion_counter") {
            throw new SignalError(409, "stale_assertion_counter");
          }
          throw new SignalError(401, "invalid_assertion");
        }
      }
      const advanced = await authStore.advanceAssertionCounter({
        keyId: proof.keyId, nextSignCount, expectedRpIdHash,
        expectedEnv: env, expectedBundleId: proof.bundleId, expectedPlatform: proof.platform, now: currentNow,
      });
      if (!advanced.ok) {
        throw new SignalError(advanced.code === "stale_assertion_counter" ? 409 : 401, advanced.code);
      }
      return { deviceHash, grantGeneration: advanced.grantGeneration };
    }

    // Google Play Integrity (Android).
    if (mode === "strict") {
      try {
        await verifyPlayIntegrityToken(proof.integrityToken, {
          expectedPackageName: proof.bundleId,
          allowedCertDigests: deps.playIntegrityCertDigests ?? [],
          clientData,
          now: currentNow,
          publicKeys: deps.playIntegrityPublicKeys,
          decodeToken: deps.decodePlayIntegrityToken,
        });
      } catch {
        throw new SignalError(401, "invalid_play_integrity");
      }
    }
    const deviceHash = await deriveSignalDeviceHash("google_play_integrity", proof.keyId);
    const grantGeneration = await authStore.nextDeviceGrantGeneration(
      proof.keyId, env, proof.platform, proof.bundleId, currentNow,
    );
    return { deviceHash, grantGeneration };
  }

  async function handleGrant(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validateSignalGrantRequest(await readSignalJson(http, SIGNAL_ATTEST_BODY_LIMIT)));
    await checkLimit("grant", await clientScope(ctx));
    await checkRegisterSecret(http);
    const currentNow = now();
    if (!await authStore.consumeChallenge(req.challenge, currentNow)) {
      throw new SignalError(401, "invalid_challenge");
    }
    if (req.env === "sandbox" && !deps.allowSandbox) {
      throw new SignalError(403, "sandbox_disabled");
    }
    const voucherValid = await verifyHubGrantVoucher({
      roomPublicKey: req.roomPublicKey,
      roomId: req.roomId,
      hubId: req.hubId,
      deviceId: req.deviceId,
      spkiSHA256: req.spkiSHA256,
      roomEpoch: req.roomEpoch,
      voucherExp: req.voucherExp,
      hubGrantVoucher: req.hubGrantVoucher,
      now: currentNow,
      maxVoucherTtlMs: deps.maxVoucherTtlMs,
    });
    if (!voucherValid) throw new SignalError(401, "invalid_voucher");

    const clientData = buildSignalAttestClientData({
      challenge: req.challenge,
      roomId: req.roomId,
      deviceId: req.deviceId,
      env: req.env,
      platform: req.platform,
      bundleId: req.bundleId,
    });
    const { deviceHash, grantGeneration } = await verifyHardwareProof(req, req.env, clientData);

    const issuedAt = now();
    const expiresAt = issuedAt + signalTokenTtlForEnv(req.env);
    const clientSignalToken = await sealSignalToken(sealKeys, {
      v: 1,
      scope: "client",
      roomId: req.roomId,
      hubId: req.hubId,
      deviceId: req.deviceId,
      deviceHash,
      spkiSHA256: req.spkiSHA256,
      roomEpoch: req.roomEpoch,
      grantGeneration,
      env: req.env,
      platform: req.platform,
      iat: issuedAt,
      exp: expiresAt,
    }, issuedAt);

    let hubSignalToken: string | undefined;
    if (req.includeHubToken !== false) {
      hubSignalToken = await sealSignalToken(sealKeys, {
        v: 1,
        scope: "hub",
        roomId: req.roomId,
        roomPublicKey: req.roomPublicKey,
        hubId: req.hubId,
        deviceHash,
        spkiSHA256: req.spkiSHA256,
        roomEpoch: req.roomEpoch,
        grantGeneration,
        env: req.env,
        platform: req.platform,
        iat: issuedAt,
        exp: expiresAt,
      }, issuedAt);
    }

    return json({
      clientSignalToken,
      ...(hubSignalToken ? { hubSignalToken } : {}),
      roomId: req.roomId,
      roomEpoch: req.roomEpoch,
      expiresAt,
      grantGeneration,
    });
  }

  async function handleRevoke(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validateSignalRevokeRequest(await readSignalJson(http, SIGNAL_BODY_LIMIT)));
    await checkLimit("revoke", await clientScope(ctx));
    const currentNow = now();

    if ("clientSignalToken" in req) {
      try {
        const sealed = await unsealSignalToken(sealKeys, req.clientSignalToken, currentNow);
        if (sealed.scope !== "client") throw new SignalError(401, "invalid_signal_token");
        await roomBroker.revokeRoom(sealed.roomId, {
          target: { deviceHash: sealed.deviceHash, grantGeneration: sealed.grantGeneration, expiresAt: sealed.exp },
        }, currentNow);
      } catch (error) {
        if (!(error instanceof SignalError && error.code === "token_expired")) throw error;
      }
      return json({ ok: true });
    }

    const sealed = await unsealSignalToken(sealKeys, req.hubSignalToken, currentNow);
    if (sealed.scope !== "hub" || sealed.roomId !== req.roomId) {
      throw new SignalError(401, "invalid_signal_token");
    }
    const proofOk = await verifyHubRevokeProof({
      roomPublicKey: req.roomPublicKey,
      roomId: req.roomId,
      targetDeviceHash: req.target?.deviceHash,
      targetGrantGeneration: req.target?.grantGeneration,
      bumpRoomEpoch: req.bumpRoomEpoch,
      minRoomEpoch: req.minRoomEpoch,
      ts: req.ts,
      nonce: req.nonce,
      signature: req.signature,
      now: currentNow,
    });
    if (!proofOk) throw new SignalError(401, "invalid_revoke_signature");
    const nonceFresh = await authStore.consumeOneTimeNonce(
      `revoke:${req.roomId}`,
      req.nonce,
      currentNow + HUB_PROOF_MAX_SKEW_MS * 2,
      currentNow,
    );
    if (!nonceFresh) throw new SignalError(401, "invalid_revoke_signature");

    const result = await roomBroker.revokeRoom(req.roomId, {
      ...(req.target ? {
        target: {
          deviceHash: req.target.deviceHash,
          grantGeneration: req.target.grantGeneration,
          expiresAt: req.target.expiresAt ?? (currentNow + signalTokenTtlForEnv("production")),
        },
      } : {}),
      bumpRoomEpoch: req.bumpRoomEpoch,
      minRoomEpoch: req.minRoomEpoch,
      hubRoomEpoch: sealed.roomEpoch,
    }, currentNow);
    return json({ ok: true, minRoomEpoch: result.minRoomEpoch, kickedCount: result.kickedCount });
  }

  async function handlePairingSessionCreate(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validatePairingSessionRequest(await readSignalJson(http, SIGNAL_BODY_LIMIT)));
    const ipHash = await clientScope(ctx);
    await checkLimit("pairing_session_hour", ipHash, HOUR_MS);
    const currentNow = now();
    const sessionId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt = currentNow + PAIRING_SESSION_TTL_MS;

    const slot = await authStore.acquirePairingSlot(ipHash, sessionId, maxConcurrentPairing, expiresAt, currentNow);
    if (!slot.allowed) throw new SignalError(429, "rate_limited", slot.retryAfterMs);

    try {
      await roomBroker.initPairingSession(sessionId, {
        sessionId,
        hubId: req.hubId,
        spkiSHA256: req.spkiSHA256,
        joinSecretHash: req.joinSecretHash,
        ipHash,
        createdAt: currentNow,
        expiresAt,
      });
    } catch (error) {
      await authStore.releasePairingSlot(ipHash, sessionId, currentNow);
      throw error;
    }

    const hubPairingToken = await sealPairingToken(sealKeys, {
      v: 1,
      scope: "pairing_hub",
      sessionId,
      hubId: req.hubId,
      spkiSHA256: req.spkiSHA256,
      iat: currentNow,
      exp: expiresAt,
    }, currentNow);
    const ice = resolveIceConfig(iceServers, currentNow);
    return json({
      sessionId,
      hubPairingToken,
      expiresAt,
      iceServers: ice.iceServers,
      ...(ice.expiresAt !== undefined ? { iceExpiresAt: ice.expiresAt } : {}),
    });
  }

  async function handlePairingSessionDelete(http: Request): Promise<Response> {
    const token = extractBearerToken(http);
    if (!token) throw new SignalError(401, "invalid_pairing_token");
    const currentNow = now();
    const sealed = await unsealPairingToken(sealKeys, token, currentNow);
    if (sealed.scope !== "pairing_hub") throw new SignalError(401, "invalid_pairing_token");
    await roomBroker.cancelPairingSession(sealed.sessionId, sealed.hubId, currentNow);
    return json({ ok: true });
  }

  async function handlePairingJoin(http: Request, ctx: SignalRequestContext): Promise<Response> {
    const req = validated(validatePairingJoinRequest(await readSignalJson(http, SIGNAL_ATTEST_BODY_LIMIT)));
    await checkLimit("pairing_join", await clientScope(ctx));
    await checkRegisterSecret(http);
    const currentNow = now();
    if (!await authStore.consumeChallenge(req.challenge, currentNow)) {
      throw new SignalError(401, "invalid_challenge");
    }
    if (req.env === "sandbox" && !deps.allowSandbox) {
      throw new SignalError(403, "sandbox_disabled");
    }
    const clientData = buildPairingAttestClientData({
      challenge: req.challenge,
      sessionId: req.sessionId,
      env: req.env,
      platform: req.platform,
      bundleId: req.bundleId,
    });
    const { deviceHash } = await verifyHardwareProof(req, req.env, clientData);
    const outcome = await roomBroker.joinPairingSession(req.sessionId, req.inviteProof, deviceHash, currentNow);
    if (!outcome.ok) {
      const status = outcome.code === "pairing_session_not_found" ? 404
        : outcome.code === "pairing_session_expired" ? 410
        : outcome.code === "pairing_slot_taken" ? 409
        : 403;
      throw new SignalError(status, outcome.code);
    }

    const issuedAt = now();
    const clientPairingToken = await sealPairingToken(sealKeys, {
      v: 1,
      scope: "pairing_client",
      sessionId: req.sessionId,
      hubId: outcome.hubId,
      spkiSHA256: outcome.spkiSHA256,
      deviceHash,
      env: req.env,
      iat: issuedAt,
      exp: outcome.expiresAt,
    }, issuedAt);
    const ice = resolveIceConfig(iceServers, issuedAt);
    return json({
      sessionId: req.sessionId,
      clientPairingToken,
      expiresAt: outcome.expiresAt,
      iceServers: ice.iceServers,
      ...(ice.expiresAt !== undefined ? { iceExpiresAt: ice.expiresAt } : {}),
    });
  }

  /** Edge pre-auth executed BEFORE upgrading WS or waking HubSignalRoomDurableObject. */
  async function authenticateWebSocketUpgrade(request: Request): Promise<ConnectPeerParams> {
    const pathname = new URL(request.url).pathname;
    const route = routes.get(pathname);
    if (route !== "room_ws" && route !== "pairing_ws") throw new SignalError(404, "not_found");
    if (request.method !== "GET") throw new SignalError(405, "method_not_allowed");
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      throw new SignalError(426, "upgrade_required");
    }
    const token = extractBearerToken(request);
    const currentNow = now();

    if (route === "room_ws") {
      if (!token) throw new SignalError(401, "invalid_signal_token");
      const sealed = await unsealSignalToken(sealKeys, token, currentNow);
      if (sealed.env === "sandbox" && !deps.allowSandbox) {
        throw new SignalError(403, "sandbox_disabled");
      }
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
          const parsedProof = parseHubWsProofHeader(rawProof);
          if (!parsedProof || !sealed.roomPublicKey) throw new SignalError(401, "invalid_hub_proof");
          const ok = await verifyHubWsProof({
            roomPublicKey: sealed.roomPublicKey,
            roomId: sealed.roomId,
            clusterEpoch,
            ts: parsedProof.ts,
            nonce: parsedProof.nonce,
            signature: parsedProof.signature,
            now: currentNow,
          });
          if (!ok) throw new SignalError(401, "invalid_hub_proof");
        } else if (deps.requireHubWsProof) {
          throw new SignalError(401, "invalid_hub_proof");
        }
      }
      return {
        kind: "room",
        role: sealed.scope,
        roomId: sealed.roomId,
        hubId: sealed.hubId,
        spkiSHA256: sealed.spkiSHA256,
        ...(sealed.deviceId ? { deviceId: sealed.deviceId } : {}),
        deviceHash: sealed.deviceHash,
        grantGeneration: sealed.grantGeneration,
        roomEpoch: sealed.roomEpoch,
        clusterEpoch,
        exp: sealed.exp,
      };
    }

    if (!token) throw new SignalError(401, "invalid_pairing_token");
    const sealed = await unsealPairingToken(sealKeys, token, currentNow);
    if (sealed.env === "sandbox" && !deps.allowSandbox) {
      throw new SignalError(403, "sandbox_disabled");
    }
    return {
      kind: "pairing",
      role: sealed.scope === "pairing_hub" ? "hub" : "client",
      roomId: sealed.sessionId,
      hubId: sealed.hubId,
      spkiSHA256: sealed.spkiSHA256,
      deviceHash: sealed.deviceHash ?? sealed.hubId,
      grantGeneration: 1,
      roomEpoch: 1,
      clusterEpoch: 0,
      exp: sealed.exp,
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
      return handlePairingSessionDelete(http);
    }
    const isGet = route === "health" || route === "challenge";
    if (http.method !== (isGet ? "GET" : "POST")) throw new SignalError(405, "method_not_allowed");
    switch (route) {
      case "health":
        return json({ ok: true, attestMode: mode, ready: true });
      case "challenge": {
        await checkLimit("challenge", await clientScope(ctx));
        const challenge = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
        const issued = now();
        const expiresAt = issued + challengeTtl;
        await authStore.issueChallenge({ challenge, expiresAt, now: issued });
        return json({ challenge, expiresAt });
      }
      case "signal_grant":
        return handleGrant(http, ctx);
      case "signal_revoke":
        return handleRevoke(http, ctx);
      case "pairing_session":
        return handlePairingSessionCreate(http, ctx);
      case "pairing_join":
        return handlePairingJoin(http, ctx);
    }
  }

  async function fetch(request: Request, ctx: SignalRequestContext = {}): Promise<Response> {
    const event = routes.get(new URL(request.url).pathname) ?? "unknown";
    let response: Response;
    let code: SignalErrorCode | undefined;
    try {
      response = await dispatch(request, event, ctx);
    } catch (error) {
      const failure = error instanceof SignalError ? error : new SignalError(500, "internal_error");
      code = failure.code;
      response = json(
        { ok: false, code, ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}) },
        failure.status,
        failure.retryAfterMs,
      );
    }
    try {
      deps.log?.({ event, status: response.status, ...(code ? { code } : {}) });
    } catch { /* observer error */ }
    return response;
  }

  return { fetch, authenticateWebSocketUpgrade };
}
