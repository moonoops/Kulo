// SPDX-License-Identifier: Apache-2.0
import { parseSignalSettings, type ParsedSignalSettings, type SignalEnvironment } from "../core/config.js";
import { createSignalHandler, type SignalHandlerDeps, type SignalRoomBroker } from "../core/handler.js";
import { readBoundedBody } from "../core/http.js";
import { parseIceServersJson, resolveIceConfig } from "../core/ice-config.js";
import {
  SignalRoomEngine, type ConnectPeerParams, type PairingJoinOutcome, type PersistedPairingSession,
  type RoomRevokeCommand, type RoomRevokeResult, type SignalRoomStorage, type SignalRoomStorageTx,
  type SignalWebSocket,
} from "../core/room-engine.js";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "../core/schema.js";
import { parseSealKeyRing, type SealKeyRing } from "../core/sealed-token.js";
import {
  checkStateTime, evaluateAssertionCounter, evaluatePairingSlots, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type AssertionCounterUpdate, type IssuedChallenge, type PairingSlotEntry,
  type RateLimitResult, type RateWindow, type SaveAttestResult, type SignalAttestKeyRecord,
  type SignalAuthStateStore,
} from "../core/state-store.js";

interface CfDurableObjectId { toString(): string }
export interface CfDurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

export interface CfWebSocket extends SignalWebSocket {
  accept(): void;
}

export interface CfWebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

export interface CfWebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;
}

export interface CfDurableObjectState {
  storage: SignalRoomStorage;
  blockConcurrencyWhile<T>(operation: () => Promise<T>): Promise<T>;
  acceptWebSocket?(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): CfWebSocket[];
  setWebSocketAutoResponse?(pair?: CfWebSocketRequestResponsePair): void;
}

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CloudflareSignalWorkerEnv extends SignalEnvironment {
  SIGNAL_AUTH: CfDurableObjectNamespace;
  SIGNAL_ROOM: CfDurableObjectNamespace;
}

declare const WebSocketPair: (new () => CfWebSocketPair) | undefined;
declare const WebSocketRequestResponsePair: (new (request: string, response: string) => CfWebSocketRequestResponsePair) | undefined;

type AuthCommand =
  | { op: "issueChallenge"; now: number; expiresAt: number }
  | { op: "consumeChallenge"; now: number }
  | { op: "consumeOneTimeNonce"; now: number; expiresAt: number }
  | { op: "getAttestRecord" }
  | { op: "saveAttestRecord"; record: SignalAttestKeyRecord }
  | { op: "advanceAssertionCounter"; update: AssertionCounterUpdate }
  | { op: "nextDeviceGrantGeneration"; keyId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId; now: number }
  | { op: "checkRateLimit"; now: number; limit: number; windowMs: number }
  | { op: "acquirePairingSlot"; sessionId: string; maxConcurrent: number; expiresAt: number; now: number }
  | { op: "releasePairingSlot"; sessionId: string; now: number };

type RoomCommand =
  | { op: "initPairingSession"; session: Omit<PersistedPairingSession, "clientJoined"> }
  | { op: "joinPairingSession"; inviteProof: string; deviceHash: string; now: number }
  | { op: "cancelPairingSession"; expectedHubId: string; now: number }
  | { op: "revoke"; command: RoomRevokeCommand; now: number };

const AUTH_RPC_URL = "https://signal-auth.invalid/operation";
const ROOM_RPC_URL = "https://signal-room.invalid/operation";
const ROOM_WS_URL = "https://signal-room.invalid/ws";
const INTERNAL_PEER_HEADER = "x-kulo-signal-peer";
const RPC_LIMIT = 16_384;
const decoder = new TextDecoder();

type AuthRpcResult =
  | void | boolean | number | SignalAttestKeyRecord | SaveAttestResult
  | AdvanceAssertionResult | RateLimitResult;

type RoomRpcResult = void | boolean | PairingJoinOutcome | RoomRevokeResult;

async function callDoRpc<T>(
  objects: CfDurableObjectNamespace,
  shard: string,
  url: string,
  command: object,
): Promise<T> {
  // Always obtain stub in the active request's I/O context; never cache stubs or pending fetch Promises.
  const stub = objects.get(objects.idFromName(shard));
  const response = await stub.fetch(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  }));
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("signal_state_unavailable");
  }
  const reply: unknown = JSON.parse(decoder.decode(await readBoundedBody(response, RPC_LIMIT)));
  if (!reply || typeof reply !== "object" || !("value" in reply)) throw new Error("invalid_state_response");
  return (reply.value === null ? undefined : reply.value) as T;
}

export class CloudflareSignalAuthStore implements SignalAuthStateStore {
  constructor(private readonly objects: CfDurableObjectNamespace) {}

  #call<T extends AuthRpcResult>(shard: string, command: AuthCommand): Promise<T> {
    return callDoRpc<T>(this.objects, shard, AUTH_RPC_URL, command);
  }

  issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    return this.#call(`challenge:${challenge}`, { op: "issueChallenge", expiresAt, now });
  }
  consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.#call(`challenge:${challenge}`, { op: "consumeChallenge", now });
  }
  consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    return this.#call(`nonce:${namespace}:${nonce}`, { op: "consumeOneTimeNonce", expiresAt, now });
  }
  getAttestRecord(keyId: string): Promise<SignalAttestKeyRecord | undefined> {
    return this.#call(`key:${keyId}`, { op: "getAttestRecord" });
  }
  saveAttestRecord(record: SignalAttestKeyRecord): Promise<SaveAttestResult> {
    return this.#call(`key:${record.keyId}`, { op: "saveAttestRecord", record: projectAttestRecord(record) });
  }
  advanceAssertionCounter(update: AssertionCounterUpdate): Promise<AdvanceAssertionResult> {
    return this.#call(`key:${update.keyId}`, { op: "advanceAssertionCounter", update });
  }
  nextDeviceGrantGeneration(
    keyId: string,
    env: SignalEnv,
    platform: SignalPlatform,
    bundleId: SignalBundleId,
    now: number,
  ): Promise<number> {
    return this.#call(`key:${keyId}`, { op: "nextDeviceGrantGeneration", keyId, env, platform, bundleId, now });
  }
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    return this.#call(`rate:${bucket}`, { op: "checkRateLimit", limit, windowMs, now });
  }
  acquirePairingSlot(
    ipHash: string,
    sessionId: string,
    maxConcurrent: number,
    expiresAt: number,
    now: number,
  ): Promise<RateLimitResult> {
    return this.#call(`pairing-slots:${ipHash}`, { op: "acquirePairingSlot", sessionId, maxConcurrent, expiresAt, now });
  }
  releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    return this.#call(`pairing-slots:${ipHash}`, { op: "releasePairingSlot", sessionId, now });
  }
}

export class CloudflareSignalRoomBroker implements SignalRoomBroker {
  constructor(private readonly objects: CfDurableObjectNamespace) {}

  #call<T extends RoomRpcResult>(shard: string, command: RoomCommand): Promise<T> {
    return callDoRpc<T>(this.objects, shard, ROOM_RPC_URL, command);
  }

  initPairingSession(sessionId: string, session: Omit<PersistedPairingSession, "clientJoined">): Promise<void> {
    return this.#call(`pair:${sessionId}`, { op: "initPairingSession", session });
  }

  joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<PairingJoinOutcome> {
    return this.#call(`pair:${sessionId}`, { op: "joinPairingSession", inviteProof, deviceHash, now });
  }

  cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean> {
    return this.#call(`pair:${sessionId}`, { op: "cancelPairingSession", expectedHubId, now });
  }

  revokeRoom(roomId: string, command: RoomRevokeCommand, now: number): Promise<RoomRevokeResult> {
    return this.#call(`room:${roomId}`, { op: "revoke", command, now });
  }

  upgradeWebSocket(_request: Request, peer: ConnectPeerParams): Promise<Response> {
    const shard = peer.kind === "pairing" ? `pair:${peer.roomId}` : `room:${peer.roomId}`;
    const stub = this.objects.get(this.objects.idFromName(shard));
    const headers = new Headers({
      upgrade: "websocket",
      [INTERNAL_PEER_HEADER]: JSON.stringify(peer),
    });
    return stub.fetch(new Request(ROOM_WS_URL, { method: "GET", headers }));
  }
}

interface TemporaryEntry { expiresAt: number }
interface ChallengeEntry extends TemporaryEntry { consumed: boolean }
interface PairingSlotStorage extends TemporaryEntry { entries: PairingSlotEntry[] }

/** SQLite-backed DO sharded by challenge, keyId, nonce, rate bucket, or IP pairing slot. */
export class SignalAuthDurableObject {
  constructor(private readonly ctx: CfDurableObjectState, _env?: CloudflareSignalWorkerEnv) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.url !== AUTH_RPC_URL) return new Response(null, { status: 404 });
    let command: AuthCommand;
    try {
      command = JSON.parse(decoder.decode(await readBoundedBody(request, RPC_LIMIT))) as AuthCommand;
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!command || typeof command !== "object") return new Response(null, { status: 400 });
    const value = await this.ctx.storage.transaction(tx => this.#execute(tx, command));
    return Response.json({ value: value ?? null });
  }

  async #execute(tx: SignalRoomStorageTx, command: AuthCommand): Promise<AuthRpcResult> {
    if ("now" in command) checkStateTime(command.now);
    switch (command.op) {
      case "issueChallenge": {
        checkStateTime(command.expiresAt);
        if (command.expiresAt <= command.now) return;
        const current = await tx.get<ChallengeEntry>("temporary");
        if (current && current.expiresAt > command.now) throw new Error("challenge_already_issued");
        await tx.put("temporary", { expiresAt: command.expiresAt, consumed: false });
        await tx.setAlarm(command.expiresAt);
        return;
      }
      case "consumeChallenge": {
        const current = await tx.get<ChallengeEntry>("temporary");
        if (!current || current.consumed || current.expiresAt <= command.now) return false;
        await tx.put("temporary", { expiresAt: current.expiresAt, consumed: true });
        return true;
      }
      case "consumeOneTimeNonce": {
        checkStateTime(command.expiresAt);
        if (command.expiresAt <= command.now) return false;
        const current = await tx.get<TemporaryEntry>("temporary");
        if (current && current.expiresAt > command.now) return false;
        await tx.put("temporary", { expiresAt: command.expiresAt });
        await tx.setAlarm(command.expiresAt);
        return true;
      }
      case "getAttestRecord":
        return tx.get<SignalAttestKeyRecord>("attestation");
      case "saveAttestRecord": {
        if (await tx.get("attestation")) return { ok: false, code: "key_already_attested" };
        await tx.put("attestation", projectAttestRecord(command.record));
        return { ok: true };
      }
      case "advanceAssertionCounter": {
        const record = await tx.get<SignalAttestKeyRecord>("attestation");
        const result = evaluateAssertionCounter(record, command.update);
        if (record && result.ok) {
          await tx.put("attestation", {
            ...record,
            lastSignCount: command.update.nextSignCount,
            grantGeneration: result.grantGeneration,
          });
        }
        return result;
      }
      case "nextDeviceGrantGeneration": {
        const existing = await tx.get<SignalAttestKeyRecord>("attestation");
        if (!existing) {
          await tx.put("attestation", {
            keyId: command.keyId, spkiB64Url: "", rpIdHashHex: "",
            env: command.env, platform: command.platform, bundleId: command.bundleId,
            lastSignCount: 0, grantGeneration: 1,
          });
          return 1;
        }
        const nextGen = existing.grantGeneration + 1;
        await tx.put("attestation", { ...existing, grantGeneration: nextGen });
        return nextGen;
      }
      case "checkRateLimit": {
        const current = await tx.get<RateWindow>("temporary");
        const { result, next } = evaluateRateWindow(current, command.limit, command.windowMs, command.now);
        if (next) {
          await tx.put("temporary", next);
          if (next.expiresAt !== current?.expiresAt) await tx.setAlarm(next.expiresAt);
        }
        return result;
      }
      case "acquirePairingSlot": {
        const current = await tx.get<PairingSlotStorage>("temporary");
        const { result, next } = evaluatePairingSlots(
          current?.entries,
          command.sessionId,
          command.maxConcurrent,
          command.expiresAt,
          command.now,
        );
        if (next) {
          const maxExp = next.reduce((max, item) => Math.max(max, item.expiresAt), command.expiresAt);
          await tx.put("temporary", { expiresAt: maxExp, entries: next });
          await tx.setAlarm(maxExp);
        }
        return result;
      }
      case "releasePairingSlot": {
        const current = await tx.get<PairingSlotStorage>("temporary");
        if (!current) return;
        const remaining = current.entries.filter(item => item.expiresAt > command.now && item.sessionId !== command.sessionId);
        if (remaining.length === 0) {
          await tx.put("temporary", { expiresAt: command.now, entries: [] });
          await tx.setAlarm(command.now);
          return;
        }
        const maxExp = remaining.reduce((max, item) => Math.max(max, item.expiresAt), command.now + 1);
        await tx.put("temporary", { expiresAt: maxExp, entries: remaining });
        await tx.setAlarm(maxExp);
        return;
      }
      default:
        throw new Error("unknown_auth_operation");
    }
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const current = await storage.get<TemporaryEntry>("temporary");
      if (!current) return;
      if (current.expiresAt > Date.now()) {
        await storage.setAlarm(current.expiresAt);
        return;
      }
      await storage.deleteAlarm();
      await storage.deleteAll();
    });
  }
}

export interface HubSignalRoomDurableObjectOptions {
  now?: () => number;
  createWebSocketPair?: () => CfWebSocketPair;
  createUpgradeResponse?: (client: CfWebSocket) => Response;
}

/**
 * SQLite-backed Hibernatable WebSocket Durable Object for formal `room:<roomId>` and 10-minute `pair:<sessionId>`.
 * Registers plain-text `"ping"` -> `"pong"` auto-response in constructor so idle Hubs cost 0 wakeups.
 */
export class HubSignalRoomDurableObject {
  readonly #engine: SignalRoomEngine;
  readonly #createWebSocketPair: () => CfWebSocketPair;
  readonly #createUpgradeResponse: (client: CfWebSocket) => Response;

  constructor(
    private readonly ctx: CfDurableObjectState,
    private readonly env?: Partial<CloudflareSignalWorkerEnv>,
    options: HubSignalRoomDurableObjectOptions = {},
  ) {
    if (typeof WebSocketRequestResponsePair === "function") {
      this.ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair("ping", "pong"));
    } else {
      this.ctx.setWebSocketAutoResponse?.({ request: "ping", response: "pong" });
    }
    const configuredIceServers = parseIceServersJson(env?.SIGNAL_ICE_SERVERS_JSON);
    const now = options.now ?? Date.now;
    this.#createWebSocketPair = options.createWebSocketPair ?? (() => {
      if (typeof WebSocketPair !== "function") throw new Error("websocket_pair_unavailable");
      return new WebSocketPair();
    });
    this.#createUpgradeResponse = options.createUpgradeResponse
      ?? (client => new Response(null, { status: 101, webSocket: client } as ResponseInit));

    this.#engine = new SignalRoomEngine({
      storage: this.ctx.storage,
      acceptWebSocket: (ws, tags) => {
        if (!this.ctx.acceptWebSocket) throw new Error("hibernation_unavailable");
        this.ctx.acceptWebSocket(ws as CfWebSocket, tags);
      },
      getWebSockets: tag => this.ctx.getWebSockets?.(tag) ?? [],
      blockConcurrencyWhile: op => this.ctx.blockConcurrencyWhile(op),
      now,
      getIceConfig: currentNow => resolveIceConfig(configuredIceServers, currentNow),
      onPairingClosed: async (ipHash, sessionId, currentNow) => {
        if (!this.env?.SIGNAL_AUTH) return;
        try {
          await new CloudflareSignalAuthStore(this.env.SIGNAL_AUTH).releasePairingSlot(ipHash, sessionId, currentNow);
        } catch { /* best-effort slot release */ }
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "POST" && request.url === ROOM_RPC_URL) {
      let command: RoomCommand;
      try {
        command = JSON.parse(decoder.decode(await readBoundedBody(request, RPC_LIMIT))) as RoomCommand;
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!command || typeof command !== "object") return new Response(null, { status: 400 });
      const value = await this.#executeRpc(command);
      return Response.json({ value: value ?? null });
    }

    if (request.method === "GET" && request.url === ROOM_WS_URL) {
      const peerRaw = request.headers.get(INTERNAL_PEER_HEADER);
      if (!peerRaw) return new Response(null, { status: 401 });
      let peer: ConnectPeerParams;
      try {
        peer = JSON.parse(peerRaw) as ConnectPeerParams;
      } catch {
        return new Response(null, { status: 400 });
      }
      const pair = this.#createWebSocketPair();
      const client = pair[0];
      const server = pair[1];
      await this.#engine.connectWebSocket(server, peer);
      return this.#createUpgradeResponse(client);
    }

    return new Response(null, { status: 404 });
  }

  async #executeRpc(command: RoomCommand): Promise<RoomRpcResult> {
    switch (command.op) {
      case "initPairingSession":
        await this.#engine.initPairingSession(command.session);
        return;
      case "joinPairingSession":
        return this.#engine.joinPairingSession(command.inviteProof, command.deviceHash, command.now);
      case "cancelPairingSession":
        return this.#engine.cancelPairingSession(command.expectedHubId, command.now);
      case "revoke":
        return this.#engine.revoke(command.command, command.now);
      default:
        throw new Error("unknown_room_operation");
    }
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.#engine.handleMessage(ws, message);
  }

  webSocketClose(ws: CfWebSocket): void {
    this.#engine.handleClose(ws);
  }

  webSocketError(ws: CfWebSocket): void {
    this.#engine.handleClose(ws);
  }

  async alarm(): Promise<void> {
    await this.#engine.handleAlarm();
  }
}

interface CachedWorkerConfig {
  readonly settings: ParsedSignalSettings;
  readonly sealKeys: SealKeyRing;
}

// Single-slot isolate cache keyed by settings fingerprint; retains imported SealKeyRing without caching DO bindings or Promises.
let cachedWorkerConfig: CachedWorkerConfig | undefined;

async function resolveIsolateConfig(env: SignalEnvironment): Promise<CachedWorkerConfig> {
  const settings = await parseSignalSettings(env);
  if (cachedWorkerConfig?.settings.fingerprint === settings.fingerprint) return cachedWorkerConfig;
  const sealKeys = await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  if (cachedWorkerConfig?.settings.fingerprint === settings.fingerprint) return cachedWorkerConfig;
  cachedWorkerConfig = { settings, sealKeys };
  return cachedWorkerConfig;
}

export interface CloudflareSignalWorkerOptions {
  now?: () => number;
  trustedRoots?: readonly Uint8Array[];
  rateLimits?: SignalHandlerDeps["rateLimits"];
  decodePlayIntegrityToken?: SignalHandlerDeps["decodePlayIntegrityToken"];
}

export async function createCloudflareSignalWorkerHandler(
  env: CloudflareSignalWorkerEnv,
  options: CloudflareSignalWorkerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { SIGNAL_AUTH, SIGNAL_ROOM, ...settingsEnv } = env;
  if (!SIGNAL_AUTH || !SIGNAL_ROOM) throw new Error("missing_signal_do_bindings");
  const settings = await parseSignalSettings(settingsEnv);
  const sealKeys = await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const bundle = createSignalHandler({
    teamId: settings.teamId,
    sealKeys,
    authStore: new CloudflareSignalAuthStore(SIGNAL_AUTH),
    roomBroker: new CloudflareSignalRoomBroker(SIGNAL_ROOM),
    attestMode: settings.attestMode,
    registerSecret: settings.registerSecret,
    allowSandbox: settings.allowSandbox,
    requireHubWsProof: settings.requireHubWsProof,
    playIntegrityCertDigests: settings.playIntegrityCertDigests,
    playIntegrityPublicKeys: settings.playIntegrityPublicKeys,
    iceServers: settings.iceServers,
    now: options.now,
    trustedRoots: options.trustedRoots,
    rateLimits: options.rateLimits,
    decodePlayIntegrityToken: options.decodePlayIntegrityToken,
  });
  return request => bundle.fetch(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
}

export default {
  async fetch(request: Request, env: CloudflareSignalWorkerEnv, _ctx?: CfExecutionContext): Promise<Response> {
    try {
      const { SIGNAL_AUTH, SIGNAL_ROOM, ...settingsEnv } = env;
      if (!SIGNAL_AUTH || !SIGNAL_ROOM) throw new Error("missing_signal_do_bindings");
      const { settings, sealKeys } = await resolveIsolateConfig(settingsEnv);
      const bundle = createSignalHandler({
        teamId: settings.teamId,
        sealKeys,
        authStore: new CloudflareSignalAuthStore(SIGNAL_AUTH),
        roomBroker: new CloudflareSignalRoomBroker(SIGNAL_ROOM),
        attestMode: settings.attestMode,
        registerSecret: settings.registerSecret,
        allowSandbox: settings.allowSandbox,
        requireHubWsProof: settings.requireHubWsProof,
        playIntegrityCertDigests: settings.playIntegrityCertDigests,
        playIntegrityPublicKeys: settings.playIntegrityPublicKeys,
        iceServers: settings.iceServers,
      });
      return await bundle.fetch(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
    } catch {
      return Response.json(
        { ok: false, code: "signal_unavailable" },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  },
};
