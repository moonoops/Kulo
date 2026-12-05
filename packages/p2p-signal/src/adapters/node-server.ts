// SPDX-License-Identifier: Apache-2.0
import type { Server } from "node:http";
import {
  createNodeEdgeHttpServer, parseNodeServerBaseEnv, runNodeEdgeMainIfEntry, toNodeWebRequest,
  type ProcessEnvMap,
} from "@kulo/edge-core/node";
import {
  createConfiguredSignalHandler, type SignalAuthStateStore, type SignalEnvironment,
  type SignalHandlerBundle, type SignalRoomBroker,
} from "../core/handler.js";
import {
  SignalRoomEngine, type ConnectPeerParams, type PairingJoinOutcome, type PersistedPairingSession,
  type RoomRevokeCommand, type RoomRevokeResult, type SignalRoomStorage, type SignalRoomStorageTx,
  type SignalWebSocket,
} from "../core/room-engine.js";
import { DEFAULT_ICE_SERVERS, parseIceServersJson, resolveIceConfig, SignalError, type SignalIceServer } from "../core/schema.js";
import { NodeSqliteSignalStore } from "./node-sqlite-store.js";
import { upgradeNodeWebSocket, writeUpgradeRejection, type NodeSignalWebSocket } from "./node-ws.js";

class InMemoryRoomStorage implements SignalRoomStorage {
  readonly #entries = new Map<string, unknown>();
  #queue = Promise.resolve();
  constructor(private readonly onAlarmChanged?: (alarmAt: number | null) => void) {}
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.#entries.get(key)) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.#entries.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.#entries.delete(key); }
  async deleteAll(): Promise<void> { this.#entries.clear(); this.onAlarmChanged?.(null); }
  async setAlarm(time: number): Promise<void> { this.onAlarmChanged?.(time); }
  async deleteAlarm(): Promise<void> { this.onAlarmChanged?.(null); }
  transaction<T>(op: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T> {
    const work = this.#queue.then(() => op(this));
    this.#queue = work.then(() => {}, () => {});
    return work;
  }
}

interface ManagedRoom { readonly engine: SignalRoomEngine; readonly sockets: Map<SignalWebSocket, Set<string>>; alarmAt: number | null }
export interface NodeRoomBrokerOptions {
  authStore?: SignalAuthStateStore; sqliteStore?: NodeSqliteSignalStore;
  iceServers?: readonly SignalIceServer[]; now?: () => number;
}

export class NodeSignalRoomBroker implements SignalRoomBroker {
  readonly #rooms = new Map<string, ManagedRoom>();
  readonly #iceServers: readonly SignalIceServer[];
  readonly #now: () => number;
  #alarmTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: NodeRoomBrokerOptions = {}) {
    this.#iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.#now = options.now ?? Date.now;
  }

  startAlarmLoop(intervalMs = 1000): void {
    if (this.#alarmTimer) return;
    this.#alarmTimer = setInterval(() => { void this.runDueAlarms(); }, intervalMs);
    this.#alarmTimer.unref();
  }

  stop(): void {
    if (this.#alarmTimer) { clearInterval(this.#alarmTimer); this.#alarmTimer = undefined; }
    for (const room of this.#rooms.values()) for (const ws of room.sockets.keys()) ws.close(1001, "server_shutdown");
    this.#rooms.clear();
  }

  #room(shard: string): ManagedRoom {
    const existing = this.#rooms.get(shard);
    if (existing) return existing;
    const sockets = new Map<SignalWebSocket, Set<string>>();
    const managed: ManagedRoom = { sockets, alarmAt: null, engine: undefined as unknown as SignalRoomEngine };
    const storage: SignalRoomStorage = this.options.sqliteStore
      ? this.options.sqliteStore.createRoomStorage(shard, (_s, at) => { managed.alarmAt = at; })
      : new InMemoryRoomStorage(at => { managed.alarmAt = at; });
    (managed as { engine: SignalRoomEngine }).engine = new SignalRoomEngine({
      storage,
      acceptWebSocket: (ws, tags) => { sockets.set(ws, new Set(tags)); },
      getWebSockets: tag => Array.from(sockets).filter(([, t]) => !tag || t.has(tag)).map(([ws]) => ws),
      blockConcurrencyWhile: op => op(),
      now: this.#now,
      getIceConfig: t => resolveIceConfig(this.#iceServers, t),
      onPairingClosed: async (ipHash, sessionId, t) => { await this.options.authStore?.releasePairingSlot(ipHash, sessionId, t); },
    });
    this.#rooms.set(shard, managed);
    return managed;
  }

  initPairingSession(sessionId: string, session: Omit<PersistedPairingSession, "clientJoined">): Promise<void> {
    return this.#room(`pair:${sessionId}`).engine.initPairingSession(session);
  }
  joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<PairingJoinOutcome> {
    return this.#room(`pair:${sessionId}`).engine.joinPairingSession(inviteProof, deviceHash, now);
  }
  cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean> {
    return this.#room(`pair:${sessionId}`).engine.cancelPairingSession(expectedHubId, now);
  }
  revokeRoom(roomId: string, command: RoomRevokeCommand, now: number): Promise<RoomRevokeResult> {
    return this.#room(`room:${roomId}`).engine.revoke(command, now);
  }

  async attachNodeWebSocket(ws: NodeSignalWebSocket, peer: ConnectPeerParams): Promise<void> {
    const room = this.#room(`${peer.kind === "pairing" ? "pair" : "room"}:${peer.roomId}`);
    ws.attachCallbacks({
      onMessage: (sock, data) => room.engine.handleMessage(sock, data),
      onClose: sock => { room.sockets.delete(sock); room.engine.handleClose(sock); },
    });
    if (!(await room.engine.connectWebSocket(ws, peer)).accepted) room.sockets.delete(ws);
  }

  async runDueAlarms(now = this.#now()): Promise<void> {
    const shards = new Set<string>(this.options.sqliteStore?.getDueAlarmShards(now) ?? []);
    for (const [shard, room] of this.#rooms) if (room.alarmAt !== null && room.alarmAt <= now) shards.add(shard);
    for (const shard of shards) await this.#room(shard).engine.handleAlarm();
  }
}

export function loadNodeSignalConfigFromEnv(env: ProcessEnvMap = process.env) {
  const base = parseNodeServerBaseEnv(env, { defaultPort: "8788", dbEnvVar: "SIGNAL_SQLITE_PATH", defaultDbPath: "./signal-state.sqlite" });
  const signalEnv: SignalEnvironment = {
    APPLE_TEAM_ID: env.APPLE_TEAM_ID, SIGNAL_SEAL_KEYS: env.SIGNAL_SEAL_KEYS,
    SIGNAL_ACTIVE_SEAL_KID: env.SIGNAL_ACTIVE_SEAL_KID, ATTEST_MODE: env.ATTEST_MODE,
    SIGNAL_REGISTER_SECRET: env.SIGNAL_REGISTER_SECRET, ALLOW_SANDBOX_ATTEST: env.ALLOW_SANDBOX_ATTEST,
    REQUIRE_HUB_WS_PROOF: env.REQUIRE_HUB_WS_PROOF, PLAY_INTEGRITY_CERT_DIGESTS: env.PLAY_INTEGRITY_CERT_DIGESTS,
    PLAY_INTEGRITY_PUBLIC_KEYS: env.PLAY_INTEGRITY_PUBLIC_KEYS, SIGNAL_ICE_SERVERS_JSON: env.SIGNAL_ICE_SERVERS_JSON,
  };
  return { ...base, signalEnv };
}

export interface NodeSignalServerOptions { handler: SignalHandlerBundle; roomBroker: NodeSignalRoomBroker; trustProxy?: boolean }

export function createNodeP2pSignalServer(options: NodeSignalServerOptions): Server {
  return createNodeEdgeHttpServer({
    origin: "http://signal.invalid", trustProxy: options.trustProxy,
    fetch: (request, ctx) => options.handler.fetch(request, ctx),
    onUpgrade: async (message, socket, head) => {
      try {
        const peer = await options.handler.authenticateWebSocketUpgrade(toNodeWebRequest(message, "http://signal.invalid"));
        const ws = upgradeNodeWebSocket(message, socket, head);
        if (ws) await options.roomBroker.attachNodeWebSocket(ws, peer);
      } catch (err) {
        const failure = err instanceof SignalError ? err : new SignalError(500, "internal_error");
        writeUpgradeRejection(socket, failure.status, { ok: false, code: failure.code });
      }
    },
  });
}

export async function createConfiguredNodeP2pSignalServer(config = loadNodeSignalConfigFromEnv()): Promise<Server> {
  const store = new NodeSqliteSignalStore(config.databasePath);
  const roomBroker = new NodeSignalRoomBroker({
    authStore: store, sqliteStore: store, iceServers: parseIceServersJson(config.signalEnv.SIGNAL_ICE_SERVERS_JSON),
  });
  roomBroker.startAlarmLoop();
  const cleanup = () => { roomBroker.stop(); store.close(); };
  try {
    const { handler } = await createConfiguredSignalHandler(config.signalEnv, store, roomBroker);
    return createNodeP2pSignalServer({ handler, roomBroker, trustProxy: config.trustProxy }).once("close", cleanup);
  } catch (err) { cleanup(); throw err; }
}

runNodeEdgeMainIfEntry(import.meta.url, async () => {
  const config = loadNodeSignalConfigFromEnv();
  return { server: await createConfiguredNodeP2pSignalServer(config), host: config.host, port: config.port };
}, "P2P signal");
