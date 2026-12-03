// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createConfiguredSignalHandler, type SignalEnvironment } from "../core/config.js";
import { SignalError } from "../core/errors.js";
import type { SignalHandlerBundle, SignalRequestContext, SignalRoomBroker } from "../core/handler.js";
import { DEFAULT_ICE_SERVERS, parseIceServersJson, resolveIceConfig, type SignalIceServer } from "../core/ice-config.js";
import {
  SignalRoomEngine, type ConnectPeerParams, type PairingJoinOutcome, type PersistedPairingSession,
  type RoomRevokeCommand, type RoomRevokeResult, type SignalRoomStorage, type SignalRoomStorageTx,
  type SignalWebSocket,
} from "../core/room-engine.js";
import type { SignalAuthStateStore } from "../core/state-store.js";
import { NodeSqliteSignalStore } from "./node-sqlite-store.js";
import { upgradeNodeWebSocket, writeUpgradeRejection, type NodeSignalWebSocket } from "./node-ws.js";

type Env = Readonly<Record<string, string | undefined>>;

class InMemoryRoomStorage implements SignalRoomStorage {
  readonly #entries = new Map<string, unknown>();
  #alarmAt: number | null = null;
  #queue = Promise.resolve();

  constructor(private readonly onAlarmChanged?: (alarmAt: number | null) => void) {}

  get alarmAt(): number | null { return this.#alarmAt; }

  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.#entries.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.#entries.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.#entries.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.#entries.clear();
    this.#alarmAt = null;
    this.onAlarmChanged?.(null);
  }
  async setAlarm(time: number): Promise<void> {
    this.#alarmAt = time;
    this.onAlarmChanged?.(time);
  }
  async deleteAlarm(): Promise<void> {
    this.#alarmAt = null;
    this.onAlarmChanged?.(null);
  }
  transaction<T>(operation: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T> {
    const work = this.#queue.then(() => operation(this));
    this.#queue = work.then(() => {}, () => {});
    return work;
  }
}

interface ManagedRoom {
  readonly shard: string;
  readonly engine: SignalRoomEngine;
  readonly sockets: Map<SignalWebSocket, Set<string>>;
  alarmAt: number | null;
}

export interface NodeRoomBrokerOptions {
  authStore?: SignalAuthStateStore;
  sqliteStore?: NodeSqliteSignalStore;
  iceServers?: readonly SignalIceServer[];
  now?: () => number;
}

/** Local Node 22 room broker supporting either InMemory or NodeSqliteSignalStore persistence. */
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
    this.#alarmTimer = setInterval(() => {
      void this.runDueAlarms();
    }, intervalMs);
    this.#alarmTimer.unref();
  }

  stop(): void {
    if (this.#alarmTimer) {
      clearInterval(this.#alarmTimer);
      this.#alarmTimer = undefined;
    }
    for (const room of this.#rooms.values()) {
      for (const ws of room.sockets.keys()) ws.close(1001, "server_shutdown");
    }
    this.#rooms.clear();
  }

  #getOrCreateRoom(shard: string): ManagedRoom {
    const existing = this.#rooms.get(shard);
    if (existing) return existing;
    const sockets = new Map<SignalWebSocket, Set<string>>();
    const managed: ManagedRoom = {
      shard,
      sockets,
      alarmAt: null,
      engine: undefined as unknown as SignalRoomEngine,
    };
    const storage: SignalRoomStorage = this.options.sqliteStore
      ? this.options.sqliteStore.createRoomStorage(shard, (_s, at) => { managed.alarmAt = at; })
      : new InMemoryRoomStorage(at => { managed.alarmAt = at; });
    const engine = new SignalRoomEngine({
      storage,
      acceptWebSocket: (ws, tags) => { sockets.set(ws, new Set(tags)); },
      getWebSockets: tag => {
        const list: SignalWebSocket[] = [];
        for (const [ws, tags] of sockets) {
          if (!tag || tags.has(tag)) list.push(ws);
        }
        return list;
      },
      blockConcurrencyWhile: op => op(),
      now: this.#now,
      getIceConfig: currentNow => resolveIceConfig(this.#iceServers, currentNow),
      onPairingClosed: async (ipHash, sessionId, currentNow) => {
        await this.options.authStore?.releasePairingSlot(ipHash, sessionId, currentNow);
      },
    });
    (managed as { engine: SignalRoomEngine }).engine = engine;
    this.#rooms.set(shard, managed);
    return managed;
  }

  async initPairingSession(sessionId: string, session: Omit<PersistedPairingSession, "clientJoined">): Promise<void> {
    await this.#getOrCreateRoom(`pair:${sessionId}`).engine.initPairingSession(session);
  }

  async joinPairingSession(sessionId: string, inviteProof: string, deviceHash: string, now: number): Promise<PairingJoinOutcome> {
    return this.#getOrCreateRoom(`pair:${sessionId}`).engine.joinPairingSession(inviteProof, deviceHash, now);
  }

  async cancelPairingSession(sessionId: string, expectedHubId: string, now: number): Promise<boolean> {
    return this.#getOrCreateRoom(`pair:${sessionId}`).engine.cancelPairingSession(expectedHubId, now);
  }

  async revokeRoom(roomId: string, command: RoomRevokeCommand, now: number): Promise<RoomRevokeResult> {
    return this.#getOrCreateRoom(`room:${roomId}`).engine.revoke(command, now);
  }

  async attachNodeWebSocket(ws: NodeSignalWebSocket, peer: ConnectPeerParams): Promise<void> {
    const shard = peer.kind === "pairing" ? `pair:${peer.roomId}` : `room:${peer.roomId}`;
    const room = this.#getOrCreateRoom(shard);
    ws.attachCallbacks({
      onMessage: (sock, data) => room.engine.handleMessage(sock, data),
      onClose: sock => {
        room.sockets.delete(sock);
        room.engine.handleClose(sock);
      },
    });
    const outcome = await room.engine.connectWebSocket(ws, peer);
    if (!outcome.accepted) room.sockets.delete(ws);
  }

  async runDueAlarms(now = this.#now()): Promise<void> {
    const shards = new Set<string>();
    for (const [shard, room] of this.#rooms) {
      if (room.alarmAt !== null && room.alarmAt <= now) shards.add(shard);
    }
    if (this.options.sqliteStore) {
      for (const shard of this.options.sqliteStore.getDueAlarmShards(now)) shards.add(shard);
    }
    for (const shard of shards) {
      await this.#getOrCreateRoom(shard).engine.handleAlarm();
    }
  }
}

export function loadNodeSignalConfigFromEnv(env: Env = process.env) {
  const port = env.PORT ?? "8788";
  if (!/^\d+$/.test(port) || Number(port) > 65_535) throw new Error("invalid_port");
  const trust = env.TRUST_PROXY ?? "false";
  if (!["true", "false", "1", "0"].includes(trust)) throw new Error("invalid_trust_proxy");
  const signalEnv: SignalEnvironment = {
    APPLE_TEAM_ID: env.APPLE_TEAM_ID,
    SIGNAL_SEAL_KEYS: env.SIGNAL_SEAL_KEYS,
    SIGNAL_ACTIVE_SEAL_KID: env.SIGNAL_ACTIVE_SEAL_KID,
    ATTEST_MODE: env.ATTEST_MODE,
    SIGNAL_REGISTER_SECRET: env.SIGNAL_REGISTER_SECRET,
    ALLOW_SANDBOX_ATTEST: env.ALLOW_SANDBOX_ATTEST,
    REQUIRE_HUB_WS_PROOF: env.REQUIRE_HUB_WS_PROOF,
    PLAY_INTEGRITY_CERT_DIGESTS: env.PLAY_INTEGRITY_CERT_DIGESTS,
    PLAY_INTEGRITY_PUBLIC_KEYS: env.PLAY_INTEGRITY_PUBLIC_KEYS,
    SIGNAL_ICE_SERVERS_JSON: env.SIGNAL_ICE_SERVERS_JSON,
  };
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(port),
    databasePath: env.SIGNAL_SQLITE_PATH ?? "./signal-state.sqlite",
    trustProxy: trust === "true" || trust === "1",
    signalEnv,
  };
}

function peerAddress(message: IncomingMessage, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const header = message.headers["x-forwarded-for"];
    const last = typeof header === "string" ? header.split(",").at(-1)?.trim() : undefined;
    if (last && isIP(last)) return last;
  }
  return message.socket.remoteAddress;
}

function incomingBody(message: IncomingMessage) {
  let detach = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      message.pause();
      const data = (chunk: Buffer) => { message.pause(); controller.enqueue(chunk); };
      const end = () => { detach(); controller.close(); };
      const failed = () => { detach(); controller.error(new Error("incomplete_request")); };
      detach = () => {
        message.pause();
        message.off("data", data).off("end", end).off("aborted", failed).off("error", failed);
      };
      message.on("data", data).once("end", end).once("aborted", failed).once("error", failed);
    },
    pull() { message.resume(); },
    cancel() { detach(); },
  }, { highWaterMark: 0 });
  return { stream, release: () => detach() };
}

function writeError(reply: ServerResponse, status: number, code: string): void {
  if (reply.destroyed) return;
  if (reply.headersSent) { reply.destroy(); return; }
  reply.shouldKeepAlive = false;
  reply.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
  reply.end(JSON.stringify({ ok: false, code }));
}

function toWebRequest(message: IncomingMessage, body?: ReturnType<typeof incomingBody>, signal?: AbortSignal): Request {
  if (!message.url?.startsWith("/") || message.url.startsWith("//")) throw new Error("invalid_target");
  const headers = new Headers();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    headers.append(message.rawHeaders[i]!, message.rawHeaders[i + 1]!);
  }
  return new Request("http://signal.invalid" + message.url, {
    method: message.method,
    headers,
    signal,
    ...(body && { body: body.stream, duplex: "half" as const }),
  });
}

export interface NodeSignalServerOptions {
  handler: SignalHandlerBundle;
  roomBroker: NodeSignalRoomBroker;
  trustProxy?: boolean;
}

export function createNodeP2pSignalServer(options: NodeSignalServerOptions): Server {
  const server = createServer({
    headersTimeout: 10_000,
    requestTimeout: 30_000,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000,
    maxHeaderSize: 16_384,
  }, (message, reply) => {
    void (async () => {
      const aborted = new AbortController();
      const disconnect = () => { if (!reply.writableFinished) aborted.abort(); };
      reply.once("close", disconnect);
      const hasBody = message.method !== "GET" && message.method !== "HEAD";
      const body = hasBody ? incomingBody(message) : undefined;
      try {
        let request: Request;
        try {
          request = toWebRequest(message, body, aborted.signal);
        } catch {
          writeError(reply, 400, "invalid_request");
          return;
        }
        const ctx: SignalRequestContext = { clientKey: peerAddress(message, options.trustProxy === true) };
        const result = await options.handler.fetch(request, ctx);
        if (reply.destroyed) { await result.body?.cancel(); return; }
        reply.statusCode = result.status;
        result.headers.forEach((value, name) => reply.setHeader(name, value));
        if (!message.complete) {
          reply.shouldKeepAlive = false;
          reply.setHeader("connection", "close");
        }
        if (result.body && message.method !== "HEAD") await pipeline(Readable.fromWeb(result.body), reply);
        else { await result.body?.cancel(); reply.end(); }
      } catch {
        writeError(reply, 500, "internal_error");
      } finally {
        body?.release();
        reply.off("close", disconnect);
      }
    })();
  });

  server.on("upgrade", (message: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const request = toWebRequest(message);
        const peer = await options.handler.authenticateWebSocketUpgrade(request);
        const ws = upgradeNodeWebSocket(message, socket, head);
        if (!ws) return;
        await options.roomBroker.attachNodeWebSocket(ws, peer);
      } catch (error) {
        const failure = error instanceof SignalError ? error : new SignalError(500, "internal_error");
        writeUpgradeRejection(socket, failure.status, { ok: false, code: failure.code });
      }
    })();
  });

  server.setTimeout(45_000);
  return server;
}

export async function createConfiguredNodeP2pSignalServer(config = loadNodeSignalConfigFromEnv()): Promise<Server> {
  const store = new NodeSqliteSignalStore(config.databasePath);
  const iceServers = parseIceServersJson(config.signalEnv.SIGNAL_ICE_SERVERS_JSON);
  const roomBroker = new NodeSignalRoomBroker({ authStore: store, sqliteStore: store, iceServers });
  roomBroker.startAlarmLoop();
  const cleanup = () => {
    roomBroker.stop();
    store.close();
  };
  try {
    const { handler } = await createConfiguredSignalHandler(config.signalEnv, store, roomBroker);
    return createNodeP2pSignalServer({ handler, roomBroker, trustProxy: config.trustProxy }).once("close", cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function main(): Promise<void> {
  const config = loadNodeSignalConfigFromEnv();
  const server = await createConfiguredNodeP2pSignalServer(config);
  try {
    const listening = once(server, "listening");
    server.listen(config.port, config.host);
    await listening;
  } catch (error) {
    server.close();
    throw error;
  }
  function stop() {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    const deadline = setTimeout(() => server.closeAllConnections(), 15_000);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
  }
  process.once("SIGINT", stop).once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const label = typeof code === "string" && /^[A-Z_]{2,48}$/.test(code) ? ` (${code})` : "";
    process.stderr.write(`P2P signal startup failed${label}. Check listener, SQLite directory, and signal settings.\n`);
    process.exitCode = 1;
  });
}
