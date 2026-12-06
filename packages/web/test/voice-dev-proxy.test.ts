import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import WebSocket, { WebSocketServer } from "ws";
import { createHubDevProxy } from "../dev-proxy";

const listen = async (s: http.Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const closeSrv = (s?: http.Server) =>
  (s?.listening ? new Promise<void>((res, rej) => s.close((e) => (e ? rej(e) : res()))) : Promise.resolve());
const nextJson = (ws: WebSocket) => new Promise<unknown>((res, rej) => {
  ws.once("message", (d) => res(JSON.parse(String(d))));
  ws.once("error", rej);
});

describe("voice through the Web development proxy", () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(req.headers.origin === `http://${req.headers.host}` ? 200 : 403, { "content-type": "application/json" });
    res.end(JSON.stringify({ origin: req.headers.origin, host: req.headers.host }));
  });
  const sockets = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  let [proxy, vite] = [undefined as http.Server | undefined, undefined as ViteDevServer | undefined];
  let [origin, upstreamOrigin] = ["", ""];
  let received: { path?: string; origin?: string; host?: string };

  beforeAll(async () => {
    upstream.on("upgrade", (req, sock, head) => {
      if (req.headers.origin !== `http://${req.headers.host}`) return void sock.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      received = { path: req.url, origin: req.headers.origin, host: req.headers.host };
      sockets.handleUpgrade(req, sock, head, (ws) => {
        clients.add(ws);
        ws.once("close", () => clients.delete(ws));
        ws.on("message", (d) => ws.send(d));
        ws.send(JSON.stringify({ type: "state", state: "listening" }));
      });
    });
    upstreamOrigin = await listen(upstream);
    proxy = http.createServer((req, res) => vite!.middlewares(req, res, () => res.writeHead(404).end()));
    vite = await createServer({
      configFile: false, logLevel: "silent", appType: "custom",
      root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      server: { middlewareMode: { server: proxy }, hmr: false, proxy: { "/api": createHubDevProxy(upstreamOrigin) } },
    });
    origin = await listen(proxy);
  });
  afterAll(async () => {
    for (const c of clients) c.terminate();
    await vite?.close();
    sockets.close();
    await Promise.all([closeSrv(proxy), closeSrv(upstream)]);
  });

  it("upgrades voice WS with matching Hub origin and rejects foreign WS and HTTP origins", async () => {
    const route = "/api/voice/calls/s1/socket?clientId=vp";
    const wsUrl = (r: string) => `${origin.replace(/^http/, "ws")}${r}`;
    const ws = new WebSocket(wsUrl(route), { origin });
    try {
      expect([await nextJson(ws), received]).toEqual([
        { type: "state", state: "listening" },
        { path: route, origin: upstreamOrigin, host: new URL(upstreamOrigin).host },
      ]);
      const echoed = nextJson(ws);
      ws.send(JSON.stringify({ type: "mute", muted: true }));
      expect(await echoed).toEqual({ type: "mute", muted: true });
    } finally { ws.terminate(); }

    const foreign = new WebSocket(wsUrl("/api/voice/calls/s1/socket"), { origin: "http://foreign.invalid" });
    try {
      const status = await new Promise<number | undefined>((res, rej) => {
        foreign.once("unexpected-response", (_r, r) => {
          r.resume();
          res(r.statusCode);
        });
        foreign.once("open", () => rej(new Error("foreign accepted")));
        foreign.once("error", rej);
      });
      expect(status).toBe(403);
    } finally {
      foreign.on("error", () => undefined);
      foreign.terminate();
    }

    const ok = await fetch(`${origin}/api/voice`, { headers: { origin } });
    expect([ok.status, await ok.json()]).toEqual([200, { origin: upstreamOrigin, host: new URL(upstreamOrigin).host }]);
    expect((await fetch(`${origin}/api/voice`, { headers: { origin: "http://foreign.invalid" } })).status).toBe(403);
  });
});
