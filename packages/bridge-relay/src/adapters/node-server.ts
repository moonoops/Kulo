// SPDX-License-Identifier: Apache-2.0
import type { Server } from "node:http";
import * as N from "@kulo/edge-core/node";
import * as H from "../core/handler.js";
import { BridgeRelayError, DEFAULT_FORWARD_TIMEOUT_MS, isBridgeRelayError } from "../core/schema.js";
import {
  BridgeTunnelEngine,
  type BridgeForwardRequest,
  type BridgeForwardResponse,
} from "../core/tunnel-engine.js";
import { NodeSqliteBridgeAuthStore } from "./node-sqlite-store.js";
import {
  upgradeNodeBridgeWebSocket,
  writeBridgeUpgradeRejection,
  type NodeBridgeWebSocket,
} from "./node-ws.js";

export interface NodeBridgeTunnelBrokerOptions {
  forwardTimeoutMs?: number;
  maxInFlight?: number;
  now?: () => number;
}

export class NodeBridgeTunnelBroker implements H.BridgeTunnelBroker {
  readonly #routes = new Map<string, BridgeTunnelEngine>();
  readonly #timeoutMs: number;
  readonly #maxInFlight?: number;
  readonly #now: () => number;

  constructor(opts: NodeBridgeTunnelBrokerOptions = {}) {
    this.#timeoutMs = opts.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
    this.#maxInFlight = opts.maxInFlight;
    this.#now = opts.now ?? Date.now;
  }

  #engineFor(routeId: string): BridgeTunnelEngine {
    let engine = this.#routes.get(routeId);
    if (!engine) {
      engine = new BridgeTunnelEngine({
        forwardTimeoutMs: this.#timeoutMs,
        maxInFlight: this.#maxInFlight,
        now: this.#now,
      });
      this.#routes.set(routeId, engine);
    }
    return engine;
  }

  attachNodeWebSocket(ws: NodeBridgeWebSocket, meta: { routeId: string; hubId: string }): void {
    if (typeof ws.preflight === "function" ? !ws.preflight() : ws.isClosed) return;
    const engine = this.#engineFor(meta.routeId);
    engine.connectHubSocket(ws, meta);
    ws.attachCallbacks({
      onMessage: (sock, data) => engine.handleMessage(sock, data),
      onClose: (sock) => {
        engine.handleClose(sock);
        if (!engine.hasActiveConnection() && this.#routes.get(meta.routeId) === engine) {
          this.#routes.delete(meta.routeId);
        }
      },
    });
  }

  forwardHttp(routeId: string, req: BridgeForwardRequest): Promise<BridgeForwardResponse> {
    const engine = this.#routes.get(routeId);
    if (!engine) return Promise.reject(new BridgeRelayError(502, "hub_offline"));
    return engine.forwardHttp(req);
  }

  hasActiveRoute(routeId: string): boolean {
    return this.#routes.get(routeId)?.hasActiveConnection() ?? false;
  }

  stop(): void {
    for (const engine of this.#routes.values()) engine.closeAll(1001, "server_shutdown");
    this.#routes.clear();
  }
}

const BRIDGE_ENV_KEYS = [
  "BRIDGE_SEAL_KEYS",
  "BRIDGE_ACTIVE_SEAL_KID",
  "BRIDGE_REGISTER_SECRET",
  "BRIDGE_FORWARD_TIMEOUT_MS",
] as const;

export function loadNodeBridgeRelayConfigFromEnv(env: N.ProcessEnvMap = process.env) {
  const base = N.parseNodeServerBaseEnv(env, {
    defaultPort: "8789",
    dbEnvVar: "BRIDGE_SQLITE_PATH",
    defaultDbPath: "./bridge-state.sqlite",
  });
  const bridgeEnv = Object.fromEntries(BRIDGE_ENV_KEYS.map((k) => [k, env[k]])) as H.BridgeRelayEnvironment;
  return { ...base, bridgeEnv };
}

export interface NodeBridgeRelayServerOptions {
  handler: H.BridgeRelayHandlerBundle;
  tunnelBroker: NodeBridgeTunnelBroker;
  trustProxy?: boolean;
}

export function createNodeBridgeRelayServer(options: NodeBridgeRelayServerOptions): Server {
  return N.createNodeEdgeHttpServer({
    origin: "http://bridge-relay.invalid",
    trustProxy: options.trustProxy,
    fetch: (request, ctx) => options.handler.fetch(request, ctx),
    onUpgrade: async (message, socket, head) => {
      try {
        const meta = await options.handler.authenticateWebSocketUpgrade(
          N.toNodeWebRequest(message, "http://bridge-relay.invalid"),
        );
        const ws = upgradeNodeBridgeWebSocket(message, socket, head);
        if (ws) options.tunnelBroker.attachNodeWebSocket(ws, meta);
      } catch (err) {
        const f = isBridgeRelayError(err) ? err : new BridgeRelayError(500, "internal_error");
        writeBridgeUpgradeRejection(socket, f.status, { ok: false, code: f.code });
      }
    },
  });
}

export async function createConfiguredNodeBridgeRelayServer(
  config = loadNodeBridgeRelayConfigFromEnv(),
  extra: Pick<H.BridgeRelayHandlerDeps, "now" | "rateLimits" | "log"> = {},
): Promise<{ server: Server; tunnelBroker: NodeBridgeTunnelBroker; store: NodeSqliteBridgeAuthStore }> {
  const settings = await H.parseBridgeRelaySettings(config.bridgeEnv);
  const store = new NodeSqliteBridgeAuthStore(config.databasePath);
  const tunnelBroker = new NodeBridgeTunnelBroker({
    forwardTimeoutMs: settings.forwardTimeoutMs,
    now: extra.now,
  });
  const server = await N.withNodeServerCleanup(
    () => {
      tunnelBroker.stop();
      store.close();
    },
    async () => {
      const { handler } = await H.createConfiguredBridgeRelayHandler(config.bridgeEnv, store, tunnelBroker, extra);
      return createNodeBridgeRelayServer({ handler, tunnelBroker, trustProxy: config.trustProxy });
    },
  );
  return { server, tunnelBroker, store };
}

N.runNodeEdgeMainIfEntry(
  import.meta.url,
  async () => {
    const config = loadNodeBridgeRelayConfigFromEnv();
    const { server } = await createConfiguredNodeBridgeRelayServer(config);
    return { server, host: config.host, port: config.port };
  },
  "Bridge relay",
);
