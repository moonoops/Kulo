// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as H from "../core/handler.js";
import { BridgeRelayError, DEFAULT_FORWARD_TIMEOUT_MS, MAX_WS_FRAME_BYTES } from "../core/schema.js";
import {
  BridgeTunnelEngine,
  type BridgeForwardRequest,
  type BridgeForwardResponse,
  type BridgeTunnelWebSocket,
} from "../core/tunnel-engine.js";

export type { CfDurableObjectNamespace, CfDurableObjectStub, CfExecutionContext } from "@kulo/edge-core";

export interface CfBridgeWebSocket extends BridgeTunnelWebSocket {
  accept(): void;
}
export interface CfWebSocketPair {
  0: CfBridgeWebSocket;
  1: CfBridgeWebSocket;
}
export interface CfWebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;
}
export interface CfBridgeDurableObjectState extends E.CfDurableObjectState {
  acceptWebSocket?(ws: CfBridgeWebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): CfBridgeWebSocket[];
  setWebSocketAutoResponse?(pair?: CfWebSocketRequestResponsePair): void;
}

export interface CloudflareBridgeRelayEnv extends H.BridgeRelayEnvironment {
  BRIDGE_AUTH: E.CfDurableObjectNamespace;
  BRIDGE_TUNNEL: E.CfDurableObjectNamespace;
  RL_BRIDGE_FORWARD?: E.CfRateLimiter;
  RL_BRIDGE_AUTH_IP?: E.CfRateLimiter;
  RL_BRIDGE_WS_IP?: E.CfRateLimiter;
}

declare const WebSocketPair: (new () => CfWebSocketPair) | undefined;
declare const WebSocketRequestResponsePair:
  | (new (request: string, response: string) => CfWebSocketRequestResponsePair)
  | undefined;

const AUTH_RPC_URL = "https://bridge-auth.invalid/operation";
const TUNNEL_WS_URL = "https://bridge-tunnel.invalid/ws";
const TUNNEL_FORWARD_URL = "https://bridge-tunnel.invalid/forward";
const INTERNAL_META_HEADER = "x-kulo-bridge-meta";
const AUTH_RPC_LIMIT = 16_384;
const UNAVAILABLE = "bridge_state_unavailable";

export class CloudflareBridgeAuthStore
  extends E.BaseCloudflareAttestStore
  implements H.BridgeAuthStateStore
{
  constructor(
    objects: E.CfDurableObjectNamespace,
    edgeRateLimiters?: ReadonlyMap<string, E.EdgeRateLimitRule>,
  ) {
    super(objects, AUTH_RPC_URL, AUTH_RPC_LIMIT, UNAVAILABLE, edgeRateLimiters);
  }
}

export class CloudflareBridgeTunnelBroker implements H.BridgeTunnelBroker {
  constructor(private readonly objects: E.CfDurableObjectNamespace) {}

  async forwardHttp(routeId: string, req: BridgeForwardRequest): Promise<BridgeForwardResponse> {
    const stub = this.objects.get(this.objects.idFromName(`route:${routeId}`));
    const res = await stub.fetch(
      new Request(TUNNEL_FORWARD_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: req.method,
          path: req.path,
          headers: req.headers,
          bodyBase64: req.body.byteLength ? E.base64Encode(req.body) : "",
        }),
      }),
    );
    const bytes = await E.readBoundedBody(res, MAX_WS_FRAME_BYTES, () => new BridgeRelayError(502, "payload_too_large"));
    let payload: unknown;
    try {
      payload = JSON.parse(E.utf8Decode(bytes));
    } catch {
      throw new BridgeRelayError(502, "bad_gateway");
    }
    if (!res.ok) {
      const code = E.isRecord(payload) && typeof payload.code === "string" ? payload.code : "bad_gateway";
      throw new BridgeRelayError(res.status, code as never);
    }
    if (!E.isRecord(payload) || typeof payload.status !== "number" || !E.isRecord(payload.headers)) {
      throw new BridgeRelayError(502, "bad_gateway");
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
    const body = typeof payload.bodyBase64 === "string" && payload.bodyBase64
      ? E.base64Decode(payload.bodyBase64)
      : new Uint8Array(0);
    return { status: payload.status, headers, body };
  }

  upgradeWebSocket(_req: Request, meta: { routeId: string; hubId: string }): Promise<Response> {
    const stub = this.objects.get(this.objects.idFromName(`route:${meta.routeId}`));
    return stub.fetch(
      new Request(TUNNEL_WS_URL, {
        method: "GET",
        headers: {
          upgrade: "websocket",
          [INTERNAL_META_HEADER]: JSON.stringify(meta),
        },
      }),
    );
  }
}

/** SQLite-backed Durable Object for single-use registration challenges and rate limiting. */
export class BridgeRelayAuthDurableObject {
  constructor(private readonly ctx: CfBridgeDurableObjectState, _env?: CloudflareBridgeRelayEnv) {}

  fetch(request: Request): Promise<Response> {
    return E.handleDoRpc<E.BaseAuthDoCommand>(request, AUTH_RPC_URL, AUTH_RPC_LIMIT, (cmd) =>
      this.ctx.storage.transaction((tx) => E.executeBaseAuthDoCommand(tx, cmd)),
    );
  }

  alarm(): Promise<void> {
    return E.runTemporaryExpiryAlarm(this.ctx);
  }
}

export interface BridgeRelayTunnelDurableObjectOptions {
  now?: () => number;
  forwardTimeoutMs?: number;
  createWebSocketPair?: () => CfWebSocketPair;
  createUpgradeResponse?: (client: CfBridgeWebSocket) => Response;
}

/** Hibernatable WebSocket Durable Object hosting one Hub reverse tunnel per `routeId`. */
export class BridgeRelayTunnelDurableObject {
  readonly #engine: BridgeTunnelEngine;
  readonly #createPair: () => CfWebSocketPair;
  readonly #createUpgrade: (client: CfBridgeWebSocket) => Response;

  constructor(
    private readonly ctx: CfBridgeDurableObjectState,
    env?: Partial<CloudflareBridgeRelayEnv>,
    opts: BridgeRelayTunnelDurableObjectOptions = {},
  ) {
    this.ctx.setWebSocketAutoResponse?.(
      typeof WebSocketRequestResponsePair === "function"
        ? new WebSocketRequestResponsePair("ping", "pong")
        : { request: "ping", response: "pong" },
    );
    const parsedTimeout = env?.BRIDGE_FORWARD_TIMEOUT_MS ? Number(env.BRIDGE_FORWARD_TIMEOUT_MS) : DEFAULT_FORWARD_TIMEOUT_MS;
    const forwardTimeoutMs = opts.forwardTimeoutMs ?? (Number.isSafeInteger(parsedTimeout) && parsedTimeout >= 1_000 ? parsedTimeout : DEFAULT_FORWARD_TIMEOUT_MS);
    this.#createPair = opts.createWebSocketPair ?? (() => {
      if (typeof WebSocketPair !== "function") throw new Error("websocket_pair_unavailable");
      return new WebSocketPair();
    });
    this.#createUpgrade = opts.createUpgradeResponse
      ?? ((client) => new Response(null, { status: 101, webSocket: client } as ResponseInit));
    this.#engine = new BridgeTunnelEngine({
      acceptWebSocket: (ws, tags) => {
        if (this.ctx.acceptWebSocket) this.ctx.acceptWebSocket(ws as CfBridgeWebSocket, tags);
        else ws.accept?.();
      },
      getWebSockets: () => this.ctx.getWebSockets?.("hub") ?? [],
      forwardTimeoutMs,
      now: opts.now ?? Date.now,
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET" && request.url === TUNNEL_WS_URL) {
      const metaRaw = request.headers.get(INTERNAL_META_HEADER);
      if (!metaRaw) return new Response(null, { status: 401 });
      let meta: { routeId?: string; hubId?: string };
      try {
        meta = JSON.parse(metaRaw) as { routeId?: string; hubId?: string };
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!meta.routeId || !meta.hubId) return new Response(null, { status: 400 });
      const pair = this.#createPair();
      this.#engine.connectHubSocket(pair[1], { routeId: meta.routeId, hubId: meta.hubId });
      return this.#createUpgrade(pair[0]);
    }
    if (request.method === "POST" && request.url === TUNNEL_FORWARD_URL) {
      try {
        const bytes = await E.readBoundedBody(request, MAX_WS_FRAME_BYTES, () => new BridgeRelayError(413, "payload_too_large"));
        const raw = JSON.parse(E.utf8Decode(bytes)) as {
          method?: string;
          path?: string;
          headers?: Record<string, string>;
          bodyBase64?: string;
        };
        if (!raw.method || !raw.path || !E.isRecord(raw.headers)) {
          return E.jsonResponse({ ok: false, code: "invalid_request" }, 400);
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.headers)) {
          if (typeof v === "string") headers[k] = v;
        }
        const body = raw.bodyBase64 ? E.base64Decode(raw.bodyBase64) : new Uint8Array(0);
        const forwarded = await this.#engine.forwardHttp({ method: raw.method, path: raw.path, headers, body });
        return E.jsonResponse({
          status: forwarded.status,
          headers: forwarded.headers,
          bodyBase64: forwarded.body.byteLength ? E.base64Encode(forwarded.body) : "",
        });
      } catch (err) {
        if (err instanceof BridgeRelayError) {
          return E.jsonResponse({ ok: false, code: err.code }, err.status, err.retryAfterMs);
        }
        return E.jsonResponse({ ok: false, code: "bad_gateway" }, 502);
      }
    }
    return new Response(null, { status: 404 });
  }

  webSocketMessage(ws: CfBridgeWebSocket, msg: string | ArrayBuffer): void {
    this.#engine.handleMessage(ws, msg);
  }

  webSocketClose(ws: CfBridgeWebSocket): void {
    this.#engine.handleClose(ws);
  }

  webSocketError(ws: CfBridgeWebSocket): void {
    this.#engine.handleClose(ws);
  }
}

const resolveIsolateConfig = E.createIsolateCache(H.parseBridgeRelaySettings, async (settings) => ({
  settings,
  sealKeys: await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid),
}));

function buildBridgeEdgeRateLimiters(
  env: Pick<CloudflareBridgeRelayEnv, "RL_BRIDGE_FORWARD" | "RL_BRIDGE_AUTH_IP" | "RL_BRIDGE_WS_IP">,
): Map<string, E.EdgeRateLimitRule> | undefined {
  const rules = new Map<string, E.EdgeRateLimitRule>();
  if (env.RL_BRIDGE_FORWARD) rules.set("bridge:forward", { limiter: env.RL_BRIDGE_FORWARD, retryAfterMs: 60_000 });
  if (env.RL_BRIDGE_AUTH_IP) {
    rules.set("bridge:challenge", { limiter: env.RL_BRIDGE_AUTH_IP, retryAfterMs: 60_000 });
    rules.set("bridge:register", { limiter: env.RL_BRIDGE_AUTH_IP, retryAfterMs: 60_000 });
  }
  if (env.RL_BRIDGE_WS_IP) rules.set("bridge:ws", { limiter: env.RL_BRIDGE_WS_IP, retryAfterMs: 60_000 });
  return rules.size > 0 ? rules : undefined;
}

function requireBindings(env: CloudflareBridgeRelayEnv) {
  const { BRIDGE_AUTH, BRIDGE_TUNNEL, RL_BRIDGE_FORWARD, RL_BRIDGE_AUTH_IP, RL_BRIDGE_WS_IP, ...settingsEnv } = env;
  if (!BRIDGE_AUTH || !BRIDGE_TUNNEL) throw new Error("missing_bridge_do_bindings");
  return {
    BRIDGE_AUTH,
    BRIDGE_TUNNEL,
    edgeRateLimiters: buildBridgeEdgeRateLimiters({ RL_BRIDGE_FORWARD, RL_BRIDGE_AUTH_IP, RL_BRIDGE_WS_IP }),
    settingsEnv,
  };
}

export async function createCloudflareBridgeRelayWorkerHandler(
  env: CloudflareBridgeRelayEnv,
  options: Pick<H.BridgeRelayHandlerDeps, "now" | "rateLimits" | "log"> = {},
): Promise<(request: Request) => Promise<Response>> {
  const { BRIDGE_AUTH, BRIDGE_TUNNEL, edgeRateLimiters, settingsEnv } = requireBindings(env);
  const settings = await H.parseBridgeRelaySettings(settingsEnv);
  const sealKeys = await E.parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const bundle = H.createBridgeRelayHandler({
    sealKeys,
    registerSecret: settings.registerSecret,
    authStore: new CloudflareBridgeAuthStore(BRIDGE_AUTH, edgeRateLimiters),
    tunnelBroker: new CloudflareBridgeTunnelBroker(BRIDGE_TUNNEL),
    ...options,
  });
  return (req) => bundle.fetch(req, { clientKey: E.cfClientKey(req) });
}

export default E.createCfWorkerEntry<CloudflareBridgeRelayEnv>("bridge_relay_unavailable", async (req, env, clientKey) => {
  const { BRIDGE_AUTH, BRIDGE_TUNNEL, edgeRateLimiters, settingsEnv } = requireBindings(env);
  const { settings, sealKeys } = await resolveIsolateConfig(settingsEnv);
  const bundle = H.createBridgeRelayHandler({
    sealKeys,
    registerSecret: settings.registerSecret,
    authStore: new CloudflareBridgeAuthStore(BRIDGE_AUTH, edgeRateLimiters),
    tunnelBroker: new CloudflareBridgeTunnelBroker(BRIDGE_TUNNEL),
  });
  return bundle.fetch(req, { clientKey });
});
