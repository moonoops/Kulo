// SPDX-License-Identifier: Apache-2.0
import {
  BaseCloudflareAttestStore, callDoRpc, checkStateTime, createIsolateCache,
  executeBaseAuthDoCommand, parseDoRpcRequest, parseSealKeyRing, runTemporaryExpiryAlarm,
  type AdvanceAssertionResult, type BaseAuthDoCommand, type CfDurableObjectNamespace,
  type CfDurableObjectState as BaseCfDoState, type CfDurableObjectStub, type CfExecutionContext,
  type RateLimitResult, type SaveAttestResult, type SealKeyRing, type TemporaryEntry,
} from "@kulo/edge-core";
import {
  createSignalHandler, evaluatePairingSlots, parseSignalSettings,
  type PairingSlotEntry, type ParsedSignalSettings, type SignalAttestKeyRecord,
  type SignalAuthStateStore, type SignalEnvironment, type SignalHandlerDeps, type SignalRoomBroker,
} from "../core/handler.js";
import {
  SignalRoomEngine, type ConnectPeerParams, type PairingJoinOutcome, type PersistedPairingSession,
  type RoomRevokeCommand, type RoomRevokeResult, type SignalRoomStorageTx, type SignalWebSocket,
} from "../core/room-engine.js";
import { parseIceServersJson, resolveIceConfig, type SignalBundleId, type SignalEnv, type SignalPlatform } from "../core/schema.js";

export type { CfDurableObjectNamespace, CfDurableObjectStub, CfExecutionContext };
export interface CfWebSocket extends SignalWebSocket { accept(): void }
export interface CfWebSocketPair { 0: CfWebSocket; 1: CfWebSocket }
export interface CfWebSocketRequestResponsePair { readonly request: string; readonly response: string }
export interface CfDurableObjectState extends BaseCfDoState {
  acceptWebSocket?(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): CfWebSocket[];
  setWebSocketAutoResponse?(pair?: CfWebSocketRequestResponsePair): void;
}
export interface CloudflareSignalWorkerEnv extends SignalEnvironment {
  SIGNAL_AUTH: CfDurableObjectNamespace; SIGNAL_ROOM: CfDurableObjectNamespace;
}

declare const WebSocketPair: (new () => CfWebSocketPair) | undefined;
declare const WebSocketRequestResponsePair: (new (request: string, response: string) => CfWebSocketRequestResponsePair) | undefined;

type AuthCommand =
  | BaseAuthDoCommand<SignalEnv, SignalPlatform, SignalBundleId>
  | { op: "consumeOneTimeNonce"; now: number; expiresAt: number }
  | { op: "nextDeviceGrantGeneration"; keyId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId; now: number }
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
const UNAVAILABLE = "signal_state_unavailable";

type AuthRpcResult =
  | void | boolean | number | SignalAttestKeyRecord | SaveAttestResult | AdvanceAssertionResult | RateLimitResult;

export class CloudflareSignalAuthStore
  extends BaseCloudflareAttestStore<SignalEnv, SignalPlatform, SignalBundleId>
  implements SignalAuthStateStore {
  constructor(objects: CfDurableObjectNamespace) { super(objects, AUTH_RPC_URL, RPC_LIMIT, UNAVAILABLE); }
  consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    return this.callRpc(`nonce:${namespace}:${nonce}`, { op: "consumeOneTimeNonce", expiresAt, now });
  }
  nextDeviceGrantGeneration(keyId: string, env: SignalEnv, platform: SignalPlatform, bundleId: SignalBundleId, now: number): Promise<number> {
    return this.callRpc(`key:${keyId}`, { op: "nextDeviceGrantGeneration", keyId, env, platform, bundleId, now });
  }
  acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult> {
    return this.callRpc(`pairing-slots:${ipHash}`, { op: "acquirePairingSlot", sessionId, maxConcurrent, expiresAt, now });
  }
  releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    return this.callRpc(`pairing-slots:${ipHash}`, { op: "releasePairingSlot", sessionId, now });
  }
}

export class CloudflareSignalRoomBroker implements SignalRoomBroker {
  constructor(private readonly objects: CfDurableObjectNamespace) {}
  #call<T>(shard: string, command: RoomCommand): Promise<T> {
    return callDoRpc<T>(this.objects, shard, ROOM_RPC_URL, command, { rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE });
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
    const stub = this.objects.get(this.objects.idFromName(`${peer.kind === "pairing" ? "pair" : "room"}:${peer.roomId}`));
    return stub.fetch(new Request(ROOM_WS_URL, {
      method: "GET", headers: new Headers({ upgrade: "websocket", [INTERNAL_PEER_HEADER]: JSON.stringify(peer) }),
    }));
  }
}

interface PairingSlotStorage extends TemporaryEntry { entries: PairingSlotEntry[] }

/** SQLite-backed DO sharded by challenge, keyId, nonce, rate bucket, or IP pairing slot. */
export class SignalAuthDurableObject {
  constructor(private readonly ctx: CfDurableObjectState, _env?: CloudflareSignalWorkerEnv) {}

  async fetch(request: Request): Promise<Response> {
    const parsed = await parseDoRpcRequest<AuthCommand>(request, AUTH_RPC_URL, RPC_LIMIT);
    if (!parsed.ok) return new Response(null, { status: parsed.status });
    return Response.json({ value: (await this.ctx.storage.transaction(tx => this.#execute(tx, parsed.command))) ?? null });
  }

  async #execute(tx: SignalRoomStorageTx, cmd: AuthCommand): Promise<AuthRpcResult> {
    if ("now" in cmd) checkStateTime(cmd.now);
    if (cmd.op === "consumeOneTimeNonce") {
      checkStateTime(cmd.expiresAt);
      if (cmd.expiresAt <= cmd.now) return false;
      const cur = await tx.get<TemporaryEntry>("temporary");
      if (cur && cur.expiresAt > cmd.now) return false;
      await tx.put("temporary", { expiresAt: cmd.expiresAt });
      await tx.setAlarm(cmd.expiresAt);
      return true;
    }
    if (cmd.op === "nextDeviceGrantGeneration") {
      const existing = await tx.get<SignalAttestKeyRecord>("attestation");
      if (!existing) {
        await tx.put("attestation", {
          keyId: cmd.keyId, spkiB64Url: "", rpIdHashHex: "",
          env: cmd.env, platform: cmd.platform, bundleId: cmd.bundleId, lastSignCount: 0, grantGeneration: 1,
        });
        return 1;
      }
      const nextGen = existing.grantGeneration + 1;
      await tx.put("attestation", { ...existing, grantGeneration: nextGen });
      return nextGen;
    }
    if (cmd.op === "acquirePairingSlot") {
      const cur = await tx.get<PairingSlotStorage>("temporary");
      const { result, next } = evaluatePairingSlots(cur?.entries, cmd.sessionId, cmd.maxConcurrent, cmd.expiresAt, cmd.now);
      if (next) {
        const maxExp = next.reduce((m, item) => Math.max(m, item.expiresAt), cmd.expiresAt);
        await tx.put("temporary", { expiresAt: maxExp, entries: next });
        await tx.setAlarm(maxExp);
      }
      return result;
    }
    if (cmd.op === "releasePairingSlot") {
      const cur = await tx.get<PairingSlotStorage>("temporary");
      if (!cur) return;
      const rem = cur.entries.filter(item => item.expiresAt > cmd.now && item.sessionId !== cmd.sessionId);
      const maxExp = rem.length ? rem.reduce((m, item) => Math.max(m, item.expiresAt), cmd.now + 1) : cmd.now;
      await tx.put("temporary", { expiresAt: maxExp, entries: rem });
      await tx.setAlarm(maxExp);
      return;
    }
    return executeBaseAuthDoCommand(tx, cmd);
  }

  alarm(): Promise<void> { return runTemporaryExpiryAlarm(this.ctx); }
}

export interface HubSignalRoomDurableObjectOptions {
  now?: () => number;
  createWebSocketPair?: () => CfWebSocketPair;
  createUpgradeResponse?: (client: CfWebSocket) => Response;
}

/** SQLite-backed Hibernatable WebSocket Durable Object for `room:<roomId>` and `pair:<sessionId>`. */
export class HubSignalRoomDurableObject {
  readonly #engine: SignalRoomEngine;
  readonly #createPair: () => CfWebSocketPair;
  readonly #createUpgrade: (client: CfWebSocket) => Response;

  constructor(
    private readonly ctx: CfDurableObjectState,
    private readonly env?: Partial<CloudflareSignalWorkerEnv>,
    options: HubSignalRoomDurableObjectOptions = {},
  ) {
    this.ctx.setWebSocketAutoResponse?.(
      typeof WebSocketRequestResponsePair === "function"
        ? new WebSocketRequestResponsePair("ping", "pong")
        : { request: "ping", response: "pong" },
    );
    const iceServers = parseIceServersJson(env?.SIGNAL_ICE_SERVERS_JSON);
    this.#createPair = options.createWebSocketPair ?? (() => {
      if (typeof WebSocketPair !== "function") throw new Error("websocket_pair_unavailable");
      return new WebSocketPair();
    });
    this.#createUpgrade = options.createUpgradeResponse ?? (client => new Response(null, { status: 101, webSocket: client } as ResponseInit));
    this.#engine = new SignalRoomEngine({
      storage: this.ctx.storage,
      acceptWebSocket: (ws, tags) => { if (!this.ctx.acceptWebSocket) throw new Error("hibernation_unavailable"); this.ctx.acceptWebSocket(ws as CfWebSocket, tags); },
      getWebSockets: tag => this.ctx.getWebSockets?.(tag) ?? [],
      blockConcurrencyWhile: op => this.ctx.blockConcurrencyWhile(op),
      now: options.now ?? Date.now,
      getIceConfig: t => resolveIceConfig(iceServers, t),
      onPairingClosed: async (ipHash, sessionId, t) => {
        if (!this.env?.SIGNAL_AUTH) return;
        try { await new CloudflareSignalAuthStore(this.env.SIGNAL_AUTH).releasePairingSlot(ipHash, sessionId, t); } catch { /* best-effort */ }
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "POST" && request.url === ROOM_RPC_URL) {
      const parsed = await parseDoRpcRequest<RoomCommand>(request, ROOM_RPC_URL, RPC_LIMIT);
      if (!parsed.ok) return new Response(null, { status: parsed.status });
      const cmd = parsed.command;
      const value = cmd.op === "initPairingSession" ? await this.#engine.initPairingSession(cmd.session)
        : cmd.op === "joinPairingSession" ? await this.#engine.joinPairingSession(cmd.inviteProof, cmd.deviceHash, cmd.now)
        : cmd.op === "cancelPairingSession" ? await this.#engine.cancelPairingSession(cmd.expectedHubId, cmd.now)
        : cmd.op === "revoke" ? await this.#engine.revoke(cmd.command, cmd.now)
        : (() => { throw new Error("unknown_room_operation"); })();
      return Response.json({ value: value ?? null });
    }
    if (request.method === "GET" && request.url === ROOM_WS_URL) {
      const peerRaw = request.headers.get(INTERNAL_PEER_HEADER);
      if (!peerRaw) return new Response(null, { status: 401 });
      let peer: ConnectPeerParams;
      try { peer = JSON.parse(peerRaw) as ConnectPeerParams; } catch { return new Response(null, { status: 400 }); }
      const pair = this.#createPair();
      await this.#engine.connectWebSocket(pair[1], peer);
      return this.#createUpgrade(pair[0]);
    }
    return new Response(null, { status: 404 });
  }

  webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> { return this.#engine.handleMessage(ws, message); }
  webSocketClose(ws: CfWebSocket): void { this.#engine.handleClose(ws); }
  webSocketError(ws: CfWebSocket): void { this.#engine.handleClose(ws); }
  alarm(): Promise<void> { return this.#engine.handleAlarm(); }
}

const resolveIsolateConfig = createIsolateCache<SignalEnvironment, ParsedSignalSettings, { settings: ParsedSignalSettings; sealKeys: SealKeyRing }>(
  parseSignalSettings,
  async settings => ({ settings, sealKeys: await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid) }),
);

export interface CloudflareSignalWorkerOptions {
  now?: () => number; trustedRoots?: readonly Uint8Array[];
  rateLimits?: SignalHandlerDeps["rateLimits"]; decodePlayIntegrityToken?: SignalHandlerDeps["decodePlayIntegrityToken"];
}

function buildWorkerBundle(
  auth: CfDurableObjectNamespace, room: CfDurableObjectNamespace,
  settings: ParsedSignalSettings, sealKeys: SealKeyRing, options: CloudflareSignalWorkerOptions = {},
) {
  return createSignalHandler({
    ...settings, sealKeys, authStore: new CloudflareSignalAuthStore(auth), roomBroker: new CloudflareSignalRoomBroker(room), ...options,
  });
}

export async function createCloudflareSignalWorkerHandler(
  env: CloudflareSignalWorkerEnv, options: CloudflareSignalWorkerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { SIGNAL_AUTH, SIGNAL_ROOM, ...settingsEnv } = env;
  if (!SIGNAL_AUTH || !SIGNAL_ROOM) throw new Error("missing_signal_do_bindings");
  const settings = await parseSignalSettings(settingsEnv);
  const sealKeys = await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const bundle = buildWorkerBundle(SIGNAL_AUTH, SIGNAL_ROOM, settings, sealKeys, options);
  return request => bundle.fetch(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
}

export default {
  async fetch(request: Request, env: CloudflareSignalWorkerEnv, _ctx?: CfExecutionContext): Promise<Response> {
    try {
      const { SIGNAL_AUTH, SIGNAL_ROOM, ...settingsEnv } = env;
      if (!SIGNAL_AUTH || !SIGNAL_ROOM) throw new Error("missing_signal_do_bindings");
      const { settings, sealKeys } = await resolveIsolateConfig(settingsEnv);
      return await buildWorkerBundle(SIGNAL_AUTH, SIGNAL_ROOM, settings, sealKeys)
        .fetch(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
    } catch {
      return Response.json({ ok: false, code: "signal_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
