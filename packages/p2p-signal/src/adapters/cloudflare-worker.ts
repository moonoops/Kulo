// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as H from "../core/handler.js";
import * as R from "../core/room-engine.js";
import * as S from "../core/schema.js";
import * as T from "../core/turn.js";

export type { CfDurableObjectNamespace, CfDurableObjectStub, CfExecutionContext } from "@kulo/edge-core";
export interface CfWebSocket extends R.SignalWebSocket { accept(): void }
export interface CfWebSocketPair { 0: CfWebSocket; 1: CfWebSocket }
export interface CfWebSocketRequestResponsePair { readonly request: string; readonly response: string }
export interface CfDurableObjectState extends E.CfDurableObjectState {
  acceptWebSocket?(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): CfWebSocket[];
  setWebSocketAutoResponse?(pair?: CfWebSocketRequestResponsePair): void;
}
export interface CloudflareSignalWorkerEnv extends H.SignalEnvironment {
  SIGNAL_AUTH: E.CfDurableObjectNamespace; SIGNAL_ROOM: E.CfDurableObjectNamespace;
  RL_SIGNAL_AUTH_IP?: E.CfRateLimiter; RL_SIGNAL_TURN_DEV?: E.CfRateLimiter;
}
declare const WebSocketPair: (new () => CfWebSocketPair) | undefined;
declare const WebSocketRequestResponsePair: (new (request: string, response: string) => CfWebSocketRequestResponsePair) | undefined;

type AuthCommand =
  | E.BaseAuthDoCommand<S.SignalEnv, S.SignalPlatform, S.SignalBundleId>
  | { op: "consumeOneTimeNonce"; now: number; expiresAt: number }
  | { op: "nextDeviceGrantGeneration"; keyId: string; env: S.SignalEnv; platform: S.SignalPlatform; bundleId: S.SignalBundleId; now: number }
  | { op: "acquirePairingSlot"; sessionId: string; maxConcurrent: number; expiresAt: number; now: number }
  | { op: "releasePairingSlot"; sessionId: string; now: number }
  | { op: "getTurnGuardState" }
  | { op: "setTurnGuardState"; state: S.TurnGuardState };
type RoomCommand =
  | { op: "initPairingSession"; session: Omit<R.PersistedPairingSession, "clientJoined"> }
  | { op: "joinPairingSession"; inviteProof: string; deviceHash: string; now: number }
  | { op: "cancelPairingSession"; expectedHubId: string; now: number }
  | { op: "revoke"; command: R.RoomRevokeCommand; now: number };

const AUTH_RPC_URL = "https://signal-auth.invalid/operation";
const ROOM_RPC_URL = "https://signal-room.invalid/operation";
const ROOM_WS_URL = "https://signal-room.invalid/ws";
const INTERNAL_PEER_HEADER = "x-kulo-signal-peer";
const TURN_GUARD_SHARD = "turn-guard:global";
const TURN_GUARD_CACHE_TTL_MS = 60_000;
const RPC_LIMIT = 16_384;
const UNAVAILABLE = "signal_state_unavailable";
type AuthRpcResult = void | boolean | number | H.SignalAttestKeyRecord | E.SaveAttestResult | E.AdvanceAssertionResult | E.RateLimitResult | S.TurnGuardState;

interface TurnGuardCacheEntry { readonly objects: E.CfDurableObjectNamespace; readonly state: S.TurnGuardState | undefined; readonly cachedAt: number }
let isolateTurnGuardCache: TurnGuardCacheEntry | undefined;

export class CloudflareSignalAuthStore
  extends E.BaseCloudflareAttestStore<S.SignalEnv, S.SignalPlatform, S.SignalBundleId>
  implements H.SignalAuthStateStore {
  constructor(
    objects: E.CfDurableObjectNamespace,
    edgeRateLimiters?: ReadonlyMap<string, E.EdgeRateLimitRule>,
  ) { super(objects, AUTH_RPC_URL, RPC_LIMIT, UNAVAILABLE, edgeRateLimiters); }
  consumeOneTimeNonce(ns: string, n: string, expiresAt: number, now: number) { return this.callRpc<boolean>(`nonce:${ns}:${n}`, { op: "consumeOneTimeNonce", expiresAt, now }); }
  nextDeviceGrantGeneration(keyId: string, env: S.SignalEnv, platform: S.SignalPlatform, bundleId: S.SignalBundleId, now: number) {
    const prefix = platform === "android" ? "play-key" : "key";
    return this.callRpc<number>(`${prefix}:${keyId}`, { op: "nextDeviceGrantGeneration", keyId, env, platform, bundleId, now });
  }
  acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number) {
    return this.callRpc<E.RateLimitResult>(`pairing-slots:${ipHash}`, { op: "acquirePairingSlot", sessionId, maxConcurrent, expiresAt, now });
  }
  releasePairingSlot(ipHash: string, sessionId: string, now: number) { return this.callRpc<void>(`pairing-slots:${ipHash}`, { op: "releasePairingSlot", sessionId, now }); }
  async getTurnGuardState(now: number): Promise<S.TurnGuardState | undefined> {
    if (isolateTurnGuardCache && isolateTurnGuardCache.objects === this.objects
      && now >= isolateTurnGuardCache.cachedAt && now - isolateTurnGuardCache.cachedAt < TURN_GUARD_CACHE_TTL_MS) {
      return isolateTurnGuardCache.state ? { ...isolateTurnGuardCache.state } : undefined;
    }
    const fetched = await this.callRpc<S.TurnGuardState | undefined>(TURN_GUARD_SHARD, { op: "getTurnGuardState" });
    isolateTurnGuardCache = { objects: this.objects, state: fetched ? { ...fetched } : undefined, cachedAt: now };
    return fetched ? { ...fetched } : undefined;
  }
  async setTurnGuardState(state: S.TurnGuardState): Promise<void> {
    await this.callRpc<void>(TURN_GUARD_SHARD, { op: "setTurnGuardState", state });
    isolateTurnGuardCache = { objects: this.objects, state: { ...state }, cachedAt: state.updatedAt };
  }
}

export class CloudflareSignalRoomBroker implements H.SignalRoomBroker {
  constructor(private readonly objects: E.CfDurableObjectNamespace) {}
  #call<T>(shard: string, cmd: RoomCommand) { return E.callDoRpc<T>(this.objects, shard, ROOM_RPC_URL, cmd, { rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE }); }
  initPairingSession(sid: string, session: Omit<R.PersistedPairingSession, "clientJoined">) { return this.#call<void>(`pair:${sid}`, { op: "initPairingSession", session }); }
  joinPairingSession(sid: string, inviteProof: string, deviceHash: string, now: number) { return this.#call<R.PairingJoinOutcome>(`pair:${sid}`, { op: "joinPairingSession", inviteProof, deviceHash, now }); }
  cancelPairingSession(sid: string, expectedHubId: string, now: number) { return this.#call<boolean>(`pair:${sid}`, { op: "cancelPairingSession", expectedHubId, now }); }
  revokeRoom(roomId: string, command: R.RoomRevokeCommand, now: number) { return this.#call<R.RoomRevokeResult>(`room:${roomId}`, { op: "revoke", command, now }); }
  upgradeWebSocket(_req: Request, peer: R.ConnectPeerParams): Promise<Response> {
    const stub = this.objects.get(this.objects.idFromName(`${peer.kind === "pairing" ? "pair" : "room"}:${peer.roomId}`));
    return stub.fetch(new Request(ROOM_WS_URL, { method: "GET", headers: { upgrade: "websocket", [INTERNAL_PEER_HEADER]: JSON.stringify(peer) } }));
  }
}

interface PairingSlotStorage extends E.TemporaryEntry { entries: H.PairingSlotEntry[] }
/** SQLite-backed DO sharded by challenge, keyId, nonce, rate bucket, or IP pairing slot. */
export class SignalAuthDurableObject {
  constructor(private readonly ctx: CfDurableObjectState, _env?: CloudflareSignalWorkerEnv) {}
  fetch(request: Request) { return E.handleDoRpc<AuthCommand>(request, AUTH_RPC_URL, RPC_LIMIT, cmd => this.ctx.storage.transaction(tx => this.#exec(tx, cmd))); }
  async #exec(tx: R.SignalRoomStorageTx, cmd: AuthCommand): Promise<AuthRpcResult> {
    if ("now" in cmd) E.checkStateTime(cmd.now);
    if (cmd.op === "consumeOneTimeNonce") {
      E.checkStateTime(cmd.expiresAt);
      const cur = await tx.get<E.TemporaryEntry>("temporary");
      if (cmd.expiresAt <= cmd.now || (cur && cur.expiresAt > cmd.now)) return false;
      await E.putDoTemp(tx, { expiresAt: cmd.expiresAt });
      return true;
    }
    if (cmd.op === "nextDeviceGrantGeneration") {
      const ex = await tx.get<H.SignalAttestKeyRecord>("attestation");
      if (ex && ex.platform !== cmd.platform) throw new Error("key_platform_mismatch");
      const next = ex ? { ...ex, grantGeneration: ex.grantGeneration + 1 }
        : { keyId: cmd.keyId, spkiB64Url: "", rpIdHashHex: "", env: cmd.env, platform: cmd.platform, bundleId: cmd.bundleId, lastSignCount: 0, grantGeneration: 1 };
      await tx.put("attestation", next);
      return next.grantGeneration;
    }
    if (cmd.op === "acquirePairingSlot" || cmd.op === "releasePairingSlot") {
      const cur = await tx.get<PairingSlotStorage>("temporary");
      if (cmd.op === "releasePairingSlot") {
        if (!cur) return;
        const { rem, maxExp } = H.prunePairingSlots(cur.entries, cmd.sessionId, cmd.now);
        return E.putDoTemp(tx, { expiresAt: rem.length ? maxExp : cmd.now, entries: rem });
      }
      const { result, next, maxExp } = H.evaluatePairingSlots(cur?.entries, cmd.sessionId, cmd.maxConcurrent, cmd.expiresAt, cmd.now);
      if (next) await E.putDoTemp(tx, { expiresAt: maxExp!, entries: next });
      return result;
    }
    if (cmd.op === "getTurnGuardState") {
      const cur = await tx.get<S.TurnGuardState>("turn_guard");
      return cur && T.isValidTurnGuardState(cur) ? cur : undefined;
    }
    if (cmd.op === "setTurnGuardState") {
      if (!T.isValidTurnGuardState(cmd.state)) throw new Error("invalid_turn_guard_state");
      await tx.put("turn_guard", cmd.state);
      return;
    }
    return E.executeBaseAuthDoCommand(tx, cmd);
  }
  alarm() { return E.runTemporaryExpiryAlarm(this.ctx); }
}

export interface HubSignalRoomDurableObjectOptions {
  now?: () => number; createWebSocketPair?: () => CfWebSocketPair; createUpgradeResponse?: (client: CfWebSocket) => Response;
}
/** SQLite-backed Hibernatable WebSocket Durable Object for `room:<roomId>` and `pair:<sessionId>`. */
export class HubSignalRoomDurableObject {
  readonly #engine: R.SignalRoomEngine;
  readonly #createPair: () => CfWebSocketPair;
  readonly #createUpgrade: (client: CfWebSocket) => Response;
  constructor(private readonly ctx: CfDurableObjectState, private readonly env?: Partial<CloudflareSignalWorkerEnv>, opts: HubSignalRoomDurableObjectOptions = {}) {
    this.ctx.setWebSocketAutoResponse?.(
      typeof WebSocketRequestResponsePair === "function" ? new WebSocketRequestResponsePair("ping", "pong") : { request: "ping", response: "pong" },
    );
    const iceServers = S.parseIceServersJson(env?.SIGNAL_ICE_SERVERS_JSON);
    this.#createPair = opts.createWebSocketPair ?? (() => {
      if (typeof WebSocketPair !== "function") throw new Error("websocket_pair_unavailable");
      return new WebSocketPair();
    });
    this.#createUpgrade = opts.createUpgradeResponse ?? (c => new Response(null, { status: 101, webSocket: c } as ResponseInit));
    let sealRingPromise: Promise<E.SealKeyRing> | undefined;
    const getSealRing = () => {
      if (!this.env?.SIGNAL_SEAL_KEYS) return Promise.reject(new S.SignalError(503, "turn_unavailable"));
      return (sealRingPromise ??= E.parseSealKeyRing(this.env.SIGNAL_SEAL_KEYS, this.env.SIGNAL_ACTIVE_SEAL_KID));
    };
    this.#engine = new R.SignalRoomEngine({
      storage: this.ctx.storage, now: opts.now ?? Date.now,
      acceptWebSocket: (ws, tags) => {
        if (!this.ctx.acceptWebSocket) throw new Error("hibernation_unavailable");
        this.ctx.acceptWebSocket(ws as CfWebSocket, tags);
      },
      getWebSockets: tag => this.ctx.getWebSockets?.(tag) ?? [],
      blockConcurrencyWhile: op => this.ctx.blockConcurrencyWhile(op),
      getIceConfig: t => S.resolveIceConfig(iceServers, t),
      unsealTurnTicket: async (ticket, now) => S.unsealTurnTicket(await getSealRing(), ticket, now),
      onPairingClosed: async (ip, sid, t) => {
        if (!this.env?.SIGNAL_AUTH) return;
        try { await new CloudflareSignalAuthStore(this.env.SIGNAL_AUTH).releasePairingSlot(ip, sid, t); } catch { /* best-effort */ }
      },
    });
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method === "POST" && request.url === ROOM_RPC_URL) {
      return E.handleDoRpc<RoomCommand>(request, ROOM_RPC_URL, RPC_LIMIT, async cmd => {
        if (cmd.op === "initPairingSession") return this.#engine.initPairingSession(cmd.session);
        if (cmd.op === "joinPairingSession") return this.#engine.joinPairingSession(cmd.inviteProof, cmd.deviceHash, cmd.now);
        if (cmd.op === "cancelPairingSession") return this.#engine.cancelPairingSession(cmd.expectedHubId, cmd.now);
        if (cmd.op === "revoke") return this.#engine.revoke(cmd.command, cmd.now);
        throw new Error("unknown_room_operation");
      });
    }
    if (request.method === "GET" && request.url === ROOM_WS_URL) {
      const peerRaw = request.headers.get(INTERNAL_PEER_HEADER);
      if (!peerRaw) return new Response(null, { status: 401 });
      let peer: R.ConnectPeerParams;
      try { peer = JSON.parse(peerRaw); } catch { return new Response(null, { status: 400 }); }
      if (peer.role === "hub" && peer.kind === "room" && peer.hubProofNonce) {
        if (!this.#engine.consumeHubProofNonce(peer.hubProofNonce.nonce, peer.hubProofNonce.expiresAt)) {
          return E.jsonResponse({ ok: false, code: "invalid_hub_proof" }, 401);
        }
      }
      const pair = this.#createPair();
      await this.#engine.connectWebSocket(pair[1], peer);
      return this.#createUpgrade(pair[0]);
    }
    return new Response(null, { status: 404 });
  }
  webSocketMessage(ws: CfWebSocket, msg: string | ArrayBuffer) { return this.#engine.handleMessage(ws, msg); }
  webSocketClose(ws: CfWebSocket) { this.#engine.handleClose(ws); }
  webSocketError(ws: CfWebSocket) { this.#engine.handleClose(ws); }
  alarm() { return this.#engine.handleAlarm(); }
}

const resolveIsolateConfig = E.createIsolateCache(H.parseSignalSettings, async settings => ({
  settings,
  sealKeys: await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid),
  turnProvider: settings.turnKeyId && settings.turnApiToken
    ? T.createCloudflareTurnProvider({ keyId: settings.turnKeyId, apiToken: settings.turnApiToken, endpointBase: settings.turnEndpointBase })
    : undefined,
}));
export interface CloudflareSignalWorkerOptions {
  now?: () => number; trustedRoots?: readonly Uint8Array[];
  rateLimits?: H.SignalHandlerDeps["rateLimits"]; decodePlayIntegrityToken?: H.SignalHandlerDeps["decodePlayIntegrityToken"];
  turnProvider?: T.TurnCredentialsProvider;
}
function buildSignalEdgeRateLimiters(
  env: Pick<CloudflareSignalWorkerEnv, "RL_SIGNAL_AUTH_IP" | "RL_SIGNAL_TURN_DEV">,
): Map<string, E.EdgeRateLimitRule> | undefined {
  const map = new Map<string, E.EdgeRateLimitRule>();
  if (env.RL_SIGNAL_AUTH_IP) {
    const rule: E.EdgeRateLimitRule = { limiter: env.RL_SIGNAL_AUTH_IP, retryAfterMs: 60_000 };
    map.set("challenge", rule);
    map.set("grant", rule);
    map.set("revoke", rule);
    map.set("pairing_join", rule);
  }
  if (env.RL_SIGNAL_TURN_DEV) {
    map.set("turn_dev", { limiter: env.RL_SIGNAL_TURN_DEV, retryAfterMs: 60_000 });
  }
  return map.size ? map : undefined;
}
function requireBindings(env: CloudflareSignalWorkerEnv) {
  const { SIGNAL_AUTH, SIGNAL_ROOM, RL_SIGNAL_AUTH_IP, RL_SIGNAL_TURN_DEV, ...settingsEnv } = env;
  if (!SIGNAL_AUTH || !SIGNAL_ROOM) throw new Error("missing_signal_do_bindings");
  return { SIGNAL_AUTH, SIGNAL_ROOM, edgeRateLimiters: buildSignalEdgeRateLimiters({ RL_SIGNAL_AUTH_IP, RL_SIGNAL_TURN_DEV }), settingsEnv };
}
const buildBundle = (
  auth: E.CfDurableObjectNamespace, room: E.CfDurableObjectNamespace,
  settings: H.ParsedSignalSettings, sealKeys: E.SealKeyRing,
  turnProvider: T.TurnCredentialsProvider | undefined,
  edgeRateLimiters?: ReadonlyMap<string, E.EdgeRateLimitRule>,
  opts: CloudflareSignalWorkerOptions = {},
) => H.createSignalHandler({
  ...settings, sealKeys, deferHubWsNonceToRoom: true, turnProvider: opts.turnProvider ?? turnProvider,
  authStore: new CloudflareSignalAuthStore(auth, edgeRateLimiters),
  roomBroker: new CloudflareSignalRoomBroker(room), ...opts,
});
export async function syncTurnBudgetGuard(
  env: Partial<CloudflareSignalWorkerEnv>,
  opts: { now?: () => number; fetchFn?: typeof fetch; graphqlEndpoint?: string } = {},
): Promise<S.TurnGuardState | undefined> {
  if (!env.SIGNAL_AUTH || !env.CF_ACCOUNT_ID?.trim() || !env.CF_ANALYTICS_API_TOKEN?.trim()) return undefined;
  const now = (opts.now ?? Date.now)();
  const degradeGb = env.TURN_BUDGET_DEGRADE_GB?.trim() ? Number(env.TURN_BUDGET_DEGRADE_GB.trim()) : S.TURN_DEGRADE_DEFAULT_GB;
  const hardStopGb = env.TURN_BUDGET_HARD_STOP_GB?.trim() ? Number(env.TURN_BUDGET_HARD_STOP_GB.trim()) : S.TURN_HARD_STOP_DEFAULT_GB;
  const usedGb = await T.fetchCloudflareTurnMonthlyGb({
    accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_ANALYTICS_API_TOKEN,
    turnKeyId: env.CF_TURN_KEY_ID, now, fetchFn: opts.fetchFn, graphqlEndpoint: opts.graphqlEndpoint,
  });
  const state: S.TurnGuardState = {
    mode: T.evaluateTurnGuardMode(usedGb, { degradeGb, hardStopGb }),
    usedGb, month: T.utcMonthKey(now), updatedAt: now,
  };
  await new CloudflareSignalAuthStore(env.SIGNAL_AUTH).setTurnGuardState(state);
  return state;
}
export async function createCloudflareSignalWorkerHandler(
  env: CloudflareSignalWorkerEnv, options: CloudflareSignalWorkerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { SIGNAL_AUTH, SIGNAL_ROOM, edgeRateLimiters, settingsEnv } = requireBindings(env);
  const settings = await H.parseSignalSettings(settingsEnv);
  const turnProvider = options.turnProvider ?? (settings.turnKeyId && settings.turnApiToken
    ? T.createCloudflareTurnProvider({ keyId: settings.turnKeyId, apiToken: settings.turnApiToken, endpointBase: settings.turnEndpointBase })
    : undefined);
  const bundle = buildBundle(SIGNAL_AUTH, SIGNAL_ROOM, settings, await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid), turnProvider, edgeRateLimiters, options);
  return req => bundle.fetch(req, { clientKey: E.cfClientKey(req) });
}
const workerFetch = E.createCfWorkerEntry<CloudflareSignalWorkerEnv>("signal_unavailable", async (req, env, clientKey) => {
  const { SIGNAL_AUTH, SIGNAL_ROOM, edgeRateLimiters, settingsEnv } = requireBindings(env);
  const { settings, sealKeys, turnProvider } = await resolveIsolateConfig(settingsEnv);
  return buildBundle(SIGNAL_AUTH, SIGNAL_ROOM, settings, sealKeys, turnProvider, edgeRateLimiters).fetch(req, { clientKey });
});
export default {
  fetch: workerFetch.fetch,
  async scheduled(_controller: { scheduledTime?: number; cron?: string }, env: CloudflareSignalWorkerEnv, _ctx?: E.CfExecutionContext): Promise<void> {
    try { await syncTurnBudgetGuard(env); } catch { /* retain previous guard state on transient analytics failure */ }
  },
};
