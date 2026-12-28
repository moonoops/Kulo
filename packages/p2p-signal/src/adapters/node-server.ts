// SPDX-License-Identifier: Apache-2.0
import type { Server } from "node:http";
import { createSerialQueue } from "@kulo/edge-core";
import * as N from "@kulo/edge-core/node";
import * as H from "../core/handler.js";
import * as R from "../core/room-engine.js";
import * as S from "../core/schema.js";
import { NodeSqliteSignalStore } from "./node-sqlite-store.js";
import { upgradeNodeWebSocket, writeUpgradeRejection, type NodeSignalWebSocket } from "./node-ws.js";

function createInMemoryRoomStorage(onAlarm?: (alarmAt: number | null) => void): R.SignalRoomStorage {
  const entries = new Map<string, unknown>();
  const enqueue = createSerialQueue();
  const s: R.SignalRoomStorage = {
    get: async <T>(k: string) => structuredClone(entries.get(k)) as T | undefined,
    put: async (k, v) => void entries.set(k, structuredClone(v)),
    delete: async k => entries.delete(k),
    deleteAll: async () => {
      entries.clear();
      onAlarm?.(null);
    },
    setAlarm: async t => onAlarm?.(t),
    deleteAlarm: async () => onAlarm?.(null),
    transaction: <T>(op: (tx: R.SignalRoomStorageTx) => Promise<T>) => enqueue(() => op(s)),
  };
  return s;
}
interface ManagedRoom { readonly engine: R.SignalRoomEngine; readonly sockets: Map<R.SignalWebSocket, Set<string>>; alarmAt: number | null }
export interface NodeRoomBrokerOptions {
  authStore?: H.SignalAuthStateStore; sqliteStore?: NodeSqliteSignalStore;
  iceServers?: readonly S.SignalIceServer[]; now?: () => number;
  unsealTurnTicket?: (ticket: string, now: number) => Promise<S.SealedTurnTicketPayload>;
}
export class NodeSignalRoomBroker implements H.SignalRoomBroker {
  readonly #rooms = new Map<string, ManagedRoom>();
  readonly #iceServers: readonly S.SignalIceServer[];
  readonly #now: () => number;
  #alarmTimer?: ReturnType<typeof setInterval>;
  constructor(private readonly options: NodeRoomBrokerOptions = {}) {
    this.#iceServers = options.iceServers ?? S.DEFAULT_ICE_SERVERS;
    this.#now = options.now ?? Date.now;
  }
  startAlarmLoop(intervalMs = 1000): void {
    this.#alarmTimer ??= setInterval(() => { void this.runDueAlarms(); }, intervalMs).unref();
  }
  stop(): void {
    clearInterval(this.#alarmTimer);
    this.#alarmTimer = undefined;
    for (const room of this.#rooms.values()) for (const ws of room.sockets.keys()) ws.close(1001, "server_shutdown");
    this.#rooms.clear();
  }
  #room(shard: string): ManagedRoom {
    const existing = this.#rooms.get(shard);
    if (existing) return existing;
    const sockets = new Map<R.SignalWebSocket, Set<string>>();
    const managed: ManagedRoom = { sockets, alarmAt: null, engine: undefined as unknown as R.SignalRoomEngine };
    const storage = this.options.sqliteStore
      ? this.options.sqliteStore.createRoomStorage(shard, (_s, at) => { managed.alarmAt = at; })
      : createInMemoryRoomStorage(at => { managed.alarmAt = at; });
    (managed as { engine: R.SignalRoomEngine }).engine = new R.SignalRoomEngine({
      storage,
      acceptWebSocket: (ws, tags) => { sockets.set(ws, new Set(tags)); },
      getWebSockets: tag => Array.from(sockets).filter(([, t]) => !tag || t.has(tag)).map(([ws]) => ws),
      blockConcurrencyWhile: op => op(), now: this.#now,
      getIceConfig: t => S.resolveIceConfig(this.#iceServers, t),
      unsealTurnTicket: this.options.unsealTurnTicket,
      onPairingClosed: async (ipHash, sessionId, t) => { await this.options.authStore?.releasePairingSlot(ipHash, sessionId, t); },
    });
    this.#rooms.set(shard, managed);
    return managed;
  }
  #evictIfIdle(shard: string) {
    if (!shard.startsWith("pair:")) return;
    const room = this.#rooms.get(shard);
    if (room && room.sockets.size === 0 && room.alarmAt === null) this.#rooms.delete(shard);
  }
  initPairingSession(sid: string, s: Omit<R.PersistedPairingSession, "clientJoined">) { return this.#room(`pair:${sid}`).engine.initPairingSession(s); }
  joinPairingSession(sid: string, proof: string, hash: string, now: number) { return this.#room(`pair:${sid}`).engine.joinPairingSession(proof, hash, now); }
  async cancelPairingSession(sid: string, hubId: string, now: number) {
    const shard = `pair:${sid}`;
    const res = await this.#room(shard).engine.cancelPairingSession(hubId, now);
    this.#evictIfIdle(shard);
    return res;
  }
  revokeRoom(roomId: string, cmd: R.RoomRevokeCommand, now: number) { return this.#room(`room:${roomId}`).engine.revoke(cmd, now); }
  async attachNodeWebSocket(ws: NodeSignalWebSocket, peer: R.ConnectPeerParams): Promise<void> {
    if (typeof ws.preflight === "function" ? !ws.preflight() : ws.isClosed) return;
    const shard = `${peer.kind === "pairing" ? "pair" : "room"}:${peer.roomId}`;
    const room = this.#room(shard);
    if (!(await room.engine.connectWebSocket(ws, peer)).accepted) {
      room.sockets.delete(ws);
      this.#evictIfIdle(shard);
      return;
    }
    ws.attachCallbacks({
      onMessage: (sock, data) => room.engine.handleMessage(sock, data),
      onClose: sock => {
        room.sockets.delete(sock);
        room.engine.handleClose(sock);
        this.#evictIfIdle(shard);
      },
    });
  }
  async runDueAlarms(now = this.#now()): Promise<void> {
    const shards = new Set<string>(this.options.sqliteStore?.getDueAlarmShards(now) ?? []);
    for (const [shard, room] of this.#rooms) if (room.alarmAt !== null && room.alarmAt <= now) shards.add(shard);
    for (const shard of shards) {
      await this.#room(shard).engine.handleAlarm();
      this.#evictIfIdle(shard);
    }
  }
}
const SIGNAL_ENV_KEYS = [
  "APPLE_TEAM_ID", "SIGNAL_SEAL_KEYS", "SIGNAL_ACTIVE_SEAL_KID", "ATTEST_MODE", "SIGNAL_REGISTER_SECRET",
  "ALLOW_SANDBOX_ATTEST", "REQUIRE_HUB_WS_PROOF", "PLAY_INTEGRITY_CERT_DIGESTS", "PLAY_INTEGRITY_PUBLIC_KEYS",
  "SIGNAL_ICE_SERVERS_JSON", "CF_TURN_KEY_ID", "CF_TURN_API_TOKEN", "CF_TURN_TTL_SECONDS", "CF_TURN_ENDPOINT_BASE",
  "CF_ACCOUNT_ID", "CF_ANALYTICS_API_TOKEN", "TURN_BUDGET_DEGRADE_GB", "TURN_BUDGET_HARD_STOP_GB", "TURN_GUARD_OVERRIDE_MODE",
] as const;
export function loadNodeSignalConfigFromEnv(env: N.ProcessEnvMap = process.env) {
  const base = N.parseNodeServerBaseEnv(env, { defaultPort: "8788", dbEnvVar: "SIGNAL_SQLITE_PATH", defaultDbPath: "./signal-state.sqlite" });
  const signalEnv = Object.fromEntries(SIGNAL_ENV_KEYS.map(k => [k, env[k]])) as H.SignalEnvironment;
  return { ...base, signalEnv };
}
export interface NodeSignalServerOptions { handler: H.SignalHandlerBundle; roomBroker: NodeSignalRoomBroker; trustProxy?: boolean }
export function createNodeP2pSignalServer(options: NodeSignalServerOptions): Server {
  return N.createNodeEdgeHttpServer({
    origin: "http://signal.invalid", trustProxy: options.trustProxy,
    fetch: (request, ctx) => options.handler.fetch(request, ctx),
    onUpgrade: async (message, socket, head) => {
      try {
        const peer = await options.handler.authenticateWebSocketUpgrade(N.toNodeWebRequest(message, "http://signal.invalid"));
        const ws = upgradeNodeWebSocket(message, socket, head);
        if (ws) await options.roomBroker.attachNodeWebSocket(ws, peer);
      } catch (err) {
        const f = err instanceof S.SignalError ? err : new S.SignalError(500, "internal_error");
        writeUpgradeRejection(socket, f.status, { ok: false, code: f.code });
      }
    },
  });
}
export async function createConfiguredNodeP2pSignalServer(config = loadNodeSignalConfigFromEnv()): Promise<Server> {
  const store = new NodeSqliteSignalStore(config.databasePath);
  let unsealTicket: ((ticket: string, now: number) => Promise<S.SealedTurnTicketPayload>) | undefined;
  const roomBroker = new NodeSignalRoomBroker({
    authStore: store, sqliteStore: store, iceServers: S.parseIceServersJson(config.signalEnv.SIGNAL_ICE_SERVERS_JSON),
    unsealTurnTicket: (ticket, now) => {
      if (!unsealTicket) throw new S.SignalError(503, "turn_unavailable");
      return unsealTicket(ticket, now);
    },
  });
  roomBroker.startAlarmLoop();
  return N.withNodeServerCleanup(() => {
    roomBroker.stop();
    store.close();
  }, async () => {
    const { handler, sealKeys } = await H.createConfiguredSignalHandler(config.signalEnv, store, roomBroker);
    unsealTicket = (ticket, now) => S.unsealTurnTicket(sealKeys, ticket, now);
    return createNodeP2pSignalServer({ handler, roomBroker, trustProxy: config.trustProxy });
  });
}
N.runNodeEdgeMainIfEntry(import.meta.url, async () => {
  const config = loadNodeSignalConfigFromEnv();
  return { server: await createConfiguredNodeP2pSignalServer(config), host: config.host, port: config.port };
}, "P2P signal");
