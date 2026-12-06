import http from "node:http";
import net from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "../packages/hub/node_modules/undici/index.js";
import { proxyFetch, retainEnvironmentProxy } from "../packages/hub/src/http-transport.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const NODE_TOKEN = "kulo-env-node-only-test-token";

async function listenRaw(server: http.Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

function useProxy(proxy: string, noProxy = ""): () => Promise<void> {
  stubEnv({
    http_proxy: "", https_proxy: "", all_proxy: "", ALL_PROXY: "", no_proxy: "",
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: noProxy,
  });
  const release = retainEnvironmentProxy();
  registerCleanup(release);
  return release;
}

function openAuthHub(authToken = HUB_TEST_ADMIN_TOKEN, nodeToken = NODE_TOKEN, httpServer = true) {
  stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "" });
  return createHubFixture({
    prefix: "kulo-http-auth-", authToken, http: httpServer,
    config: { enableLocalEnv: false, envTokens: { "test-node": nodeToken }, workerEnvIds: ["test-node"] },
  });
}

function wsStatus(url: string, token?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("WebSocket auth timeout"));
    }, 5_000);
    const finish = (cb: () => void) => {
      clearTimeout(timer);
      cb();
    };
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      finish(() => resolve(res.statusCode ?? 0));
    });
    ws.once("open", () => {
      ws.close();
      finish(() => resolve(101));
    });
    ws.once("error", (err) => finish(() => reject(err)));
  });
}

describe("streaming provider and MCP transport", () => {
  it("handles JSON POSTs, SSE streaming over proxy, and CONNECT tunneling", async () => {
    const jsonMock = await createMockHttpServer({ "POST /probe": { ok: true } });
    const relJson = useProxy("");
    const jsonRes = await proxyFetch(`${jsonMock.url}/probe`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"test":"vertex"}',
    });
    expect(await jsonRes.json()).toEqual({ ok: true });
    expect(jsonMock.requests[0]?.text).toBe('{"test":"vertex"}');
    await relJson();

    let finish!: () => void;
    const origin = await listenRaw(http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: last\n\n");
    }));
    let proxyRequests = 0;
    const proxy = http.createServer((req, res) => {
      proxyRequests++;
      const up = http.request(req.url!, { method: req.method, headers: req.headers }, (u) => {
        res.writeHead(u.statusCode!, u.headers);
        u.pipe(res);
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(up);
    });
    proxy.on("connect", (req, sock, head) => {
      proxyRequests++;
      const t = new URL(`http://${req.url}`);
      const up = net.connect(Number(t.port), t.hostname, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        sock.pipe(up);
        up.pipe(sock);
      });
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy());
      sock.on("close", () => up.destroy());
    });
    useProxy(await listenRaw(proxy));
    const dec = new TextDecoder();
    const streams = [
      () => proxyFetch(`${origin}/events`),
      () => fetch(`${origin}/native-sdk`, { method: "POST", body: "{}", signal: AbortSignal.timeout(2_000) }),
    ];
    for (let i = 0; i < streams.length; i++) {
      const reader = (await streams[i]!()).body!.getReader();
      expect(dec.decode((await reader.read()).value)).toContain("first");
      expect(proxyRequests).toBe(i + 1);
      finish();
      expect(dec.decode((await reader.read()).value)).toContain("last");
      await reader.cancel();
    }
  });

  it("honors NO_PROXY, blocks credentialed redirects, and preserves dispatcher leases", async () => {
    const dest = await createMockHttpServer({ "*": "ok" });
    let status = 302;
    const origin = await createMockHttpServer({ "*": () => ({ status, headers: { location: dest.url } }) });

    // Authorization header redirect refused under NO_PROXY
    const relNoProxy = useProxy("http://127.0.0.1:1", "127.0.0.1");
    await expect(proxyFetch(origin.url, { headers: { Authorization: "Bearer fixture-only" } })).rejects.toThrow();
    expect(dest.requests).toHaveLength(0);
    await relNoProxy();

    // Native SDK redirects carrying x-goog-api-key blocked across 301/302/303/307/308 with & without proxy
    for (const code of [301, 302, 303, 307, 308]) {
      for (const withProxy of [false, true]) {
        status = code;
        dest.requests.length = 0;
        const rel = useProxy(withProxy ? "http://127.0.0.1:1" : "", "127.0.0.1");
        const req = new Request(origin.url, { method: "POST", body: "{}", headers: { "x-goog-api-key": "synthetic-google-key" } });
        await expect(fetch(req), `${code}/${withProxy}`).rejects.toThrow();
        expect(dest.requests).toHaveLength(0);
        expect(await (await fetch(origin.url)).text()).toBe("ok");
        expect(dest.requests).toHaveLength(1);
        await rel();
      }
    }

    // Retains existing dispatcher policy and restores defaults only on final release
    const previous = getGlobalDispatcher();
    let count = 0;
    const existing = new Agent().compose((d) => (o, h) => {
      count++;
      return d(o, h);
    });
    setGlobalDispatcher(existing);
    const rel = useProxy("");
    try {
      expect(await (await fetch(dest.url)).text()).toBe("ok");
      await rel();
      expect(getGlobalDispatcher()).toBe(existing);
      expect(await (await fetch(dest.url)).text()).toBe("ok");
      expect(count).toBe(2);
    } finally {
      await rel();
      setGlobalDispatcher(previous);
      await existing.destroy();
    }

    const first = useProxy("http://127.0.0.1:1");
    const active = getGlobalDispatcher();
    const second = retainEnvironmentProxy();
    expect(active).not.toBe(previous);
    await first();
    expect(getGlobalDispatcher()).toBe(active);
    await second();
    expect(getGlobalDispatcher()).toBe(previous);
  });
});

describe("HTTP route gates and Hub management auth", () => {
  it.each([
    ["", NODE_TOKEN, "KULO_AUTH_TOKEN"],
    ["   ", NODE_TOKEN, "KULO_AUTH_TOKEN"],
    ["invalid token", NODE_TOKEN, "KULO_AUTH_TOKEN"],
    [HUB_TEST_ADMIN_TOKEN, HUB_TEST_ADMIN_TOKEN, "不能与 Hub 管理密钥相同"],
  ])("refuses invalid or node-reused admin key (%j)", async (admin, node, err) => {
    const f = await openAuthHub(admin, node, false);
    await expect(f.startHttpServer()).rejects.toThrow(err);
  });

  it("enforces HTTP/WS auth, public health, handover barrier, route precedence, and origin codes", async () => {
    const f = await openAuthHub();
    const api = f.api!;
    const rev = f.hub.getSettingsView().globalRevision;

    for (const p of ["/api/projects", "/api/capabilities", "/api/topics", "/api/settings", "/api/voice", "/api/assistant", "/api/connections"]) {
      expect((await api.get(p, { token: null })).status, p).toBe(401);
    }
    const sensitive: Array<["GET" | "POST", string]> = [
      ["GET", "/api/settings"],
      ["GET", "/api/identity/file?file=identity-agreement.md"],
      ["POST", "/api/settings/memory"],
      ["POST", "/api/topics"],
    ];
    for (const auth of [undefined, `Bearer ${NODE_TOKEN}`, HUB_TEST_ADMIN_TOKEN]) {
      for (const [method, p] of sensitive) {
        const res = await fetch(`${f.server!.url}${p}`, {
          method, headers: auth ? { Authorization: auth } : undefined, ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.status, `${method} ${p}`).toBe(401);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      }
    }
    expect((await fetch(`${f.server!.url}/api/settings?token=${NODE_TOKEN}`)).status).toBe(401);
    expect(f.hub.getSettingsView().globalRevision).toBe(rev);
    expect((await api.get<{ globalRevision: number }>("/api/settings")).data.globalRevision).toBe(rev);
    expect(f.server!.url).not.toContain(HUB_TEST_ADMIN_TOKEN);

    const wsUrl = f.server!.clientWsUrl;
    expect(await wsStatus(wsUrl)).toBe(401);
    expect(await wsStatus(wsUrl, NODE_TOKEN)).toBe(401);
    expect(await wsStatus(`${wsUrl}?token=${NODE_TOKEN}`)).toBe(401);
    expect(await wsStatus(wsUrl, HUB_TEST_ADMIN_TOKEN)).toBe(101);

    const health = await api.get<{ ok: boolean; version: string }>("/api/health", { token: null });
    expect(health.status).toBe(200);
    expect(Object.keys(health.data).sort()).toEqual(["ok", "version"]);
    expect(health.data.ok).toBe(true);

    expect((await api.get("/api/settings/model-configuration?clientId=win-1")).status).toBe(200);
    const prep = await api.post<{ error?: string }>("/api/settings/model-configuration/prepare", {});
    expect(prep.status).toBe(400);
    expect(prep.data.error).not.toContain("Unknown settings block");

    for (const [p, body, code] of [
      ["/api/connections/permission-settings", { kind: "automation" }, "connection_permission_settings_origin_required"],
      ["/api/connections/oauth/fake-session/cancel", {}, "connection_origin_required"],
    ] as const) {
      const res = await api.post<{ code?: string }>(p, body, { headers: { "sec-fetch-site": "cross-site" } });
      expect(res.status, p).toBe(403);
      expect(res.data.code).toBe(code);
    }

    f.hub.beginHandoverBarrier(30_000);
    try {
      for (const p of [
        "/api/projects", "/api/topics", "/api/topics/root/compact", "/api/settings/presentation",
        "/api/assistant/configure", "/api/connections", "/api/skills/import",
      ]) {
        const res = await api.post<{ code?: string }>(p, {});
        expect(res.status, p).toBe(503);
        expect(res.data.code).toBe("cluster_handover_in_progress");
      }
    } finally {
      f.hub.releaseHandoverBarrier();
    }
  });
});
