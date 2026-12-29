import http from "node:http";
import https from "node:https";
import type net from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { createPinnedWebSocket, EnvManager, KuloEnvAgent } from "@kulo/env";
import type { ClientToHubMessage, HubToClientMessage, HubToEnvControlMessage } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./hub-auth.js";
import { autoCleanup, registerCleanup } from "./temp-env.js";

export interface MockHttpRequest {
  method: string;
  url: URL;
  pathname: string;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
  text: string;
  json: <T = unknown>() => T;
  raw: http.IncomingMessage;
  res: http.ServerResponse;
}
export interface MockHttpResponseSpec {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}
export type MockHttpReply = MockHttpResponseSpec | unknown | void;
export type MockHttpHandler = (req: MockHttpRequest) => MockHttpReply | Promise<MockHttpReply>;
export type MockHttpRoutes = MockHttpHandler | Record<string, MockHttpHandler | MockHttpReply>;
export interface WsClientOptions {
  headers?: Record<string, string>;
  token?: string;
  expectedSpkiSHA256?: string;
  openTimeoutMs?: number;
  autoCleanup?: boolean;
}

function writeReply(res: http.ServerResponse, reply: MockHttpReply): void {
  if (res.writableEnded) return;
  if (reply === undefined) {
    res.writeHead(204);
    res.end();
    return;
  }
  const isSpec = Boolean(
    reply && typeof reply === "object" && !Array.isArray(reply) && !(reply instanceof Uint8Array)
    && ("status" in reply || "headers" in reply || "body" in reply),
  );
  const spec = (isSpec ? reply : { status: 200, body: reply }) as MockHttpResponseSpec;
  const headers: Record<string, string> = { ...spec.headers };
  if (spec.body === undefined) {
    res.writeHead(spec.status ?? 200, headers);
    res.end();
    return;
  }
  const isRaw = typeof spec.body === "string" || spec.body instanceof Uint8Array;
  headers["content-type"] ??= isRaw ? "text/plain; charset=utf-8" : "application/json";
  res.writeHead(spec.status ?? 200, headers);
  res.end(isRaw ? (spec.body as string | Uint8Array) : JSON.stringify(spec.body));
}

export async function listenServer(
  server: net.Server,
  port = 0,
  host = "127.0.0.1",
  autoClean = true,
): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const close = () => new Promise<void>((resolve) => {
    for (const s of sockets) s.destroy();
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
  if (autoClean) registerCleanup(close);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return addr.port;
}

function createRouteListener(
  scheme: "http" | "https",
  host: string,
  routes: MockHttpRoutes,
  requests: Array<{
    method: string;
    pathname: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    rawBody: Buffer;
    text: string;
  }>,
): http.RequestListener {
  return async (raw, res) => {
    const chunks: Buffer[] = [];
    for await (const c of raw) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    const text = rawBody.toString("utf8");
    const method = (raw.method ?? "GET").toUpperCase();
    const url = new URL(raw.url ?? "/", `${scheme}://${host}`);
    requests.push({ method, pathname: url.pathname, url: raw.url ?? "/", headers: raw.headers, rawBody, text });
    const req: MockHttpRequest = {
      method,
      url,
      pathname: url.pathname,
      headers: raw.headers,
      rawBody,
      text,
      raw,
      res,
      json: <T = unknown>() => (text ? (JSON.parse(text) as T) : ({} as T)),
    };
    try {
      const target = typeof routes === "function"
        ? routes
        : (routes[`${method} ${url.pathname}`] ?? routes[url.pathname] ?? routes["*"]);
      if (target === undefined) return writeReply(res, { status: 404, body: { error: "not_found" } });
      writeReply(res, typeof target === "function" ? await (target as MockHttpHandler)(req) : target);
    } catch (err) {
      writeReply(res, { status: 500, body: { error: err instanceof Error ? err.message : String(err) } });
    }
  };
}

export async function createMockHttpServer(
  routes: MockHttpRoutes,
  options: { host?: string; port?: number; autoCleanup?: boolean } = {},
) {
  const host = options.host ?? "127.0.0.1";
  const requests: Array<{
    method: string;
    pathname: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    rawBody: Buffer;
    text: string;
  }> = [];
  const server = http.createServer(createRouteListener("http", host, routes, requests));
  const port = await listenServer(server, options.port ?? 0, host, false);
  const close = autoCleanup(
    () => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
    options.autoCleanup !== false,
  );
  const origin = `http://${host}:${port}`;
  return { server, port, url: origin, origin, requests, close };
}

export async function createMockHttpsServer(
  tlsOptions: https.ServerOptions,
  routes: MockHttpRoutes,
  options: { host?: string; port?: number; autoCleanup?: boolean } = {},
) {
  const host = options.host ?? "127.0.0.1";
  const requests: Array<{
    method: string;
    pathname: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    rawBody: Buffer;
    text: string;
  }> = [];
  const server = https.createServer(tlsOptions, createRouteListener("https", host, routes, requests));
  const port = await listenServer(server, options.port ?? 0, host, false);
  const close = autoCleanup(
    () => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
    options.autoCleanup !== false,
  );
  const origin = `https://${host}:${port}`;
  return { server, port, url: origin, origin, requests, close };
}

export async function connectWsClient<TIn = Record<string, unknown>, TOut = unknown>(
  url: string,
  headersOrOpts?: Record<string, string> | WsClientOptions,
) {
  const isOpts = Boolean(
    headersOrOpts && (
      "headers" in headersOrOpts || "token" in headersOrOpts || "expectedSpkiSHA256" in headersOrOpts
      || "openTimeoutMs" in headersOrOpts || "autoCleanup" in headersOrOpts
    ),
  );
  const opts = (isOpts ? headersOrOpts : { headers: headersOrOpts as Record<string, string> | undefined }) as WsClientOptions;
  const headers: Record<string, string> = {
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    ...opts.headers,
  };
  const wsUrl = url.startsWith("http") ? url.replace(/^http/, "ws") : url;
  const ws = opts.expectedSpkiSHA256 !== undefined
    ? createPinnedWebSocket(wsUrl, { expectedSpkiSHA256: opts.expectedSpkiSHA256, headers, timeoutMs: opts.openTimeoutMs ?? 15_000 })
    : new WebSocket(wsUrl, Object.keys(headers).length ? { headers } : undefined);
  const messages: TIn[] = [];
  const listeners = new Set<() => void>();
  let cursor = 0;

  ws.on("message", (raw) => {
    const text = raw.toString("utf8");
    try {
      messages.push(JSON.parse(text) as TIn);
    } catch {
      messages.push(text as unknown as TIn);
    }
    for (const fn of listeners) fn();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`WS open timed out: ${wsUrl}`)),
      opts.openTimeoutMs ?? 15_000,
    );
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const close = autoCleanup(() => new Promise<void>((r) => {
    if (ws.readyState === WebSocket.CLOSED) return r();
    ws.once("close", () => r());
    ws.close();
  }), opts.autoCleanup !== false);

  const waitUntil = <T>(pick: () => T | undefined, timeoutMs: number, label: string): Promise<T> => {
    const hit = pick();
    if (hit !== undefined) return Promise.resolve(hit);
    return new Promise<T>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        listeners.delete(onMsg);
        ws.off("close", onClose);
        fn();
      };
      const timer = setTimeout(() => done(() => reject(new Error(`Timed out waiting for ${label}`))), timeoutMs);
      const onClose = () => done(() => reject(new Error(`WebSocket closed before ${label}`)));
      const onMsg = () => {
        const next = pick();
        if (next !== undefined) done(() => resolve(next));
      };
      listeners.add(onMsg);
      ws.once("close", onClose);
    });
  };

  return {
    ws,
    messages,
    send: (payload: TOut) => ws.send(JSON.stringify(payload)),
    sendRaw: (data: string | Buffer) => ws.send(data),
    nextJson: <T = TIn>(timeoutMs = 15_000) =>
      waitUntil<T>(() => (cursor < messages.length ? (messages[cursor++] as unknown as T) : undefined), timeoutMs, "next JSON frame"),
    waitForJson: <T = TIn>(predicate: (msg: TIn) => boolean, arg?: number | { timeoutMs?: number; after?: number }) => {
      const cfg = typeof arg === "number" ? { timeoutMs: arg } : (arg ?? {});
      return waitUntil<T>(
        () => messages.slice(cfg.after ?? 0).find(predicate) as unknown as T | undefined,
        cfg.timeoutMs ?? 15_000,
        "matching JSON frame",
      );
    },
    mark: () => messages.length,
    close,
  };
}

export async function connectHubWs(
  url: string,
  token: string | undefined = HUB_TEST_ADMIN_TOKEN,
  expectedSpkiSHA256?: string,
) {
  const client = await connectWsClient<HubToClientMessage, ClientToHubMessage>(
    url,
    { token, expectedSpkiSHA256 },
  );
  const waitType = <T extends HubToClientMessage["type"]>(
    type: T,
    fn: (m: Extract<HubToClientMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 15_000,
  ) => client.waitForJson<Extract<HubToClientMessage, { type: T }>>(
    (m) => m.type === type && fn(m as Extract<HubToClientMessage, { type: T }>),
    timeoutMs,
  );
  return { ...client, waitType };
}

export function waitWsClosed(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once("close", () => resolve());
  });
}

export function wsUpgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_r, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("error", reject);
  });
}

export async function createEnvWsHost(
  envTokens: Record<string, string>,
  opts: { capabilities?: string[]; workerEnvIds?: string[] } = {},
) {
  const manager = new EnvManager({ enableLocal: false, envTokens, workerEnvIds: opts.workerEnvIds });
  await manager.start();
  registerCleanup(() => manager.close());
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (sock) => manager.handleEnvWebSocket(sock));
  const port = await listenServer(server, 0, "127.0.0.1", false);
  registerCleanup(async () => {
    for (const s of wss.clients) s.terminate();
    await new Promise<void>((r) => wss.close(() => server.close(() => r())));
  });
  const url = `ws://127.0.0.1:${port}`;
  const connect = async (envId: string, token: string, capabilities = opts.capabilities ?? ["fs", "bash"]) => {
    const cli = await connectWsClient<HubToEnvControlMessage>(url);
    cli.send({
      type: "env.register",
      envId,
      token,
      name: envId,
      rootDir: "/tmp/env",
      platform: "darwin",
      arch: "arm64",
      capabilities,
    });
    await cli.waitForJson((m) => m.type === "hub.registered");
    return cli;
  };
  return { manager, url, port, connect };
}

export async function startEnvAgent(
  opts: ConstructorParameters<typeof KuloEnvAgent>[0],
): Promise<KuloEnvAgent> {
  const agent = new KuloEnvAgent(opts);
  await agent.start();
  registerCleanup(() => agent.stop());
  return agent;
}

export type MockHttpServerHandle = Awaited<ReturnType<typeof createMockHttpServer>>;
export type WsTestClient<TIn = Record<string, unknown>, TOut = unknown> =
  Awaited<ReturnType<typeof connectWsClient<TIn, TOut>>>;
