// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createConfiguredRelayHandler } from "../core/config.js";
import { NodeApnsTransport } from "./node-apns.js";
import { NodeSqliteRelayStateStore } from "./node-sqlite-store.js";

type Env = Readonly<Record<string, string | undefined>>;
type NodeRelayHandler = (request: Request, context: { clientKey?: string }) => Promise<Response> | Response;

export function loadNodeRelayConfigFromEnv(env: Env = process.env) {
  const port = env.PORT ?? "8080";
  if (!/^\d+$/.test(port) || Number(port) > 65_535) throw new Error("invalid_port");
  const trust = env.TRUST_PROXY ?? "false";
  if (!["true", "false", "1", "0"].includes(trust)) throw new Error("invalid_trust_proxy");
  const relayEnv = {
    APPLE_TEAM_ID: env.APPLE_TEAM_ID,
    APNS_KEY_ID: env.APNS_KEY_ID,
    APNS_PRIVATE_KEY_P8: env.APNS_PRIVATE_KEY_P8 || (env.APNS_PRIVATE_KEY_PATH
      ? readFileSync(env.APNS_PRIVATE_KEY_PATH, "utf8") : undefined),
    RELAY_SEAL_KEYS: env.RELAY_SEAL_KEYS,
    RELAY_ACTIVE_SEAL_KID: env.RELAY_ACTIVE_SEAL_KID,
    ATTEST_MODE: env.ATTEST_MODE,
    RELAY_REGISTER_SECRET: env.RELAY_REGISTER_SECRET,
    ALLOW_SANDBOX_ATTEST: env.ALLOW_SANDBOX_ATTEST,
  };
  return {
    host: env.HOST ?? "127.0.0.1", port: Number(port), databasePath: env.RELAY_SQLITE_PATH ?? "./relay-state.sqlite",
    trustProxy: trust === "true" || trust === "1",
    proxyUrl: env.APNS_PROXY_URL ?? env.HTTPS_PROXY ?? env.https_proxy ?? null, relayEnv,
  };
}

function peerAddress(message: IncomingMessage, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    // A trusted single-hop ingress appends (or overwrites with) its immediate client.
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
    // Destroying an IncomingMessage here also resets the socket carrying our 413 response.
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

async function serve(message: IncomingMessage, reply: ServerResponse, options: NodeRelayServerOptions): Promise<void> {
  const aborted = new AbortController();
  const disconnect = () => { if (!reply.writableFinished) aborted.abort(); };
  reply.once("close", disconnect);
  const hasBody = message.method !== "GET" && message.method !== "HEAD";
  const body = hasBody ? incomingBody(message) : undefined;
  try {
    let request: Request;
    try {
      if (!message.url?.startsWith("/") || message.url.startsWith("//")) throw new Error("invalid_target");
      const headers = new Headers();
      for (let i = 0; i < message.rawHeaders.length; i += 2) headers.append(message.rawHeaders[i]!, message.rawHeaders[i + 1]!);
      // Routing is local. The Host header, absolute-form targets and forwarding headers cannot select an origin.
      request = new Request("http://relay.invalid" + message.url, {
        method: message.method, headers, signal: aborted.signal, ...(body && { body: body.stream, duplex: "half" as const }),
      });
    } catch {
      writeError(reply, 400, "invalid_request");
      return;
    }
    const result = await options.handler(request, { clientKey: peerAddress(message, options.trustProxy === true) });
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
}

export interface NodeRelayServerOptions {
  handler: NodeRelayHandler;
  trustProxy?: boolean;
}

export function createNodePushRelayServer(options: NodeRelayServerOptions): Server {
  const server = createServer({
    headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000, maxHeaderSize: 16_384,
  }, (message, reply) => { void serve(message, reply, options); });
  server.setTimeout(45_000);
  return server;
}

export async function createConfiguredNodePushRelayServer(config = loadNodeRelayConfigFromEnv()): Promise<Server> {
  const transport = new NodeApnsTransport({ proxyUrl: config.proxyUrl });
  const store = new NodeSqliteRelayStateStore(config.databasePath);
  const cleanup = () => { transport.close(); store.close(); };
  try {
    const handler = await createConfiguredRelayHandler(config.relayEnv, store, transport);
    return createNodePushRelayServer({ handler, trustProxy: config.trustProxy }).once("close", cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function main(): Promise<void> {
  const config = loadNodeRelayConfigFromEnv();
  const server = await createConfiguredNodePushRelayServer(config);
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
    const label = typeof code === "string" && /^[A-Z_]{2,48}$/.test(code) ? " (" + code + ")" : "";
    process.stderr.write("Push relay startup failed" + label + ". Check listener, SQLite directory, and relay settings.\n");
    process.exitCode = 1;
  });
}
