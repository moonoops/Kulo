import http from "node:http";
import WebSocket from "ws";
import { autoCleanup } from "./temp-env.js";

export interface MockHttpRequest {
  method: string; url: URL; pathname: string; headers: http.IncomingHttpHeaders;
  rawBody: Buffer; text: string; json: <T = unknown>() => T;
  raw: http.IncomingMessage; res: http.ServerResponse;
}
export interface MockHttpResponseSpec { status?: number; headers?: Record<string, string>; body?: unknown }
export type MockHttpReply = MockHttpResponseSpec | unknown | void;
export type MockHttpHandler = (req: MockHttpRequest) => MockHttpReply | Promise<MockHttpReply>;
export type MockHttpRoutes = MockHttpHandler | Record<string, MockHttpHandler | MockHttpReply>;
export interface WsClientOptions {
  headers?: Record<string, string>; token?: string; openTimeoutMs?: number; autoCleanup?: boolean;
}

function writeReply(res: http.ServerResponse, reply: MockHttpReply): void {
  if (res.writableEnded) return;
  if (reply === undefined) { res.writeHead(204); res.end(); return; }
  const isSpec = Boolean(
    reply && typeof reply === "object" && !Array.isArray(reply) && !(reply instanceof Uint8Array) &&
    ("status" in reply || "headers" in reply || "body" in reply),
  );
  const spec = (isSpec ? reply : { status: 200, body: reply }) as MockHttpResponseSpec;
  const headers: Record<string, string> = { ...spec.headers };
  if (spec.body === undefined) { res.writeHead(spec.status ?? 200, headers); res.end(); return; }
  const isRaw = typeof spec.body === "string" || spec.body instanceof Uint8Array;
  headers["content-type"] ??= isRaw ? "text/plain; charset=utf-8" : "application/json";
  res.writeHead(spec.status ?? 200, headers);
  res.end(isRaw ? (spec.body as string | Uint8Array) : JSON.stringify(spec.body));
}

export async function createMockHttpServer(
  routes: MockHttpRoutes,
  options: { host?: string; autoCleanup?: boolean } = {},
) {
  const host = options.host ?? "127.0.0.1";
  const requests: Array<{ method: string; pathname: string; url: string; headers: http.IncomingHttpHeaders; rawBody: Buffer; text: string }> = [];
  const server = http.createServer(async (raw, res) => {
    const chunks: Buffer[] = [];
    for await (const c of raw) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    const text = rawBody.toString("utf8");
    const method = (raw.method ?? "GET").toUpperCase();
    const url = new URL(raw.url ?? "/", `http://${host}`);
    requests.push({ method, pathname: url.pathname, url: raw.url ?? "/", headers: raw.headers, rawBody, text });
    const req: MockHttpRequest = {
      method, url, pathname: url.pathname, headers: raw.headers, rawBody, text, raw, res,
      json: <T = unknown>() => (text ? (JSON.parse(text) as T) : ({} as T)),
    };
    try {
      const target = typeof routes === "function"
        ? routes : (routes[`${method} ${url.pathname}`] ?? routes[url.pathname] ?? routes["*"]);
      if (target === undefined) return writeReply(res, { status: 404, body: { error: "not_found" } });
      writeReply(res, typeof target === "function" ? await (target as MockHttpHandler)(req) : target);
    } catch (err) {
      writeReply(res, { status: 500, body: { error: err instanceof Error ? err.message : String(err) } });
    }
  });
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, host, () => res()); });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock HTTP server");
  const close = autoCleanup(
    () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
    options.autoCleanup !== false,
  );
  const origin = `http://${host}:${addr.port}`;
  return { server, port: addr.port, url: origin, origin, requests, close };
}

export async function connectWsClient<TIn = Record<string, unknown>, TOut = unknown>(
  url: string,
  headersOrOpts?: Record<string, string> | WsClientOptions,
) {
  const isOpts = Boolean(headersOrOpts && ("headers" in headersOrOpts || "token" in headersOrOpts || "openTimeoutMs" in headersOrOpts || "autoCleanup" in headersOrOpts));
  const opts = (isOpts ? headersOrOpts : { headers: headersOrOpts as Record<string, string> | undefined }) as WsClientOptions;
  const headers: Record<string, string> = { ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...opts.headers };
  const wsUrl = url.startsWith("http") ? url.replace(/^http/, "ws") : url;
  const ws = new WebSocket(wsUrl, Object.keys(headers).length ? { headers } : undefined);
  const messages: TIn[] = [];
  const listeners = new Set<() => void>();
  let cursor = 0;

  ws.on("message", (raw) => {
    const text = raw.toString("utf8");
    try { messages.push(JSON.parse(text) as TIn); } catch { messages.push(text as unknown as TIn); }
    for (const fn of listeners) fn();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS open timed out: ${wsUrl}`)), opts.openTimeoutMs ?? 5_000);
    ws.once("open", () => { clearTimeout(timer); resolve(); });
    ws.once("error", (err) => { clearTimeout(timer); reject(err); });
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
      const done = (fn: () => void) => { clearTimeout(timer); listeners.delete(onMsg); ws.off("close", onClose); fn(); };
      const timer = setTimeout(() => done(() => reject(new Error(`Timed out waiting for ${label}`))), timeoutMs);
      const onClose = () => done(() => reject(new Error(`WebSocket closed before ${label}`)));
      const onMsg = () => { const next = pick(); if (next !== undefined) done(() => resolve(next)); };
      listeners.add(onMsg); ws.once("close", onClose);
    });
  };

  return {
    ws, messages,
    send: (payload: TOut) => ws.send(JSON.stringify(payload)),
    sendRaw: (data: string | Buffer) => ws.send(data),
    nextJson: <T = TIn>(timeoutMs = 5_000) =>
      waitUntil<T>(() => (cursor < messages.length ? (messages[cursor++] as unknown as T) : undefined), timeoutMs, "next JSON frame"),
    waitForJson: <T = TIn>(predicate: (msg: TIn) => boolean, arg?: number | { timeoutMs?: number; after?: number }) => {
      const cfg = typeof arg === "number" ? { timeoutMs: arg } : (arg ?? {});
      return waitUntil<T>(() => messages.slice(cfg.after ?? 0).find(predicate) as unknown as T | undefined, cfg.timeoutMs ?? 8_000, "matching JSON frame");
    },
    mark: () => messages.length,
    close,
  };
}

export type MockHttpServerHandle = Awaited<ReturnType<typeof createMockHttpServer>>;
export type WsTestClient<TIn = Record<string, unknown>, TOut = unknown> = Awaited<ReturnType<typeof connectWsClient<TIn, TOut>>>;
