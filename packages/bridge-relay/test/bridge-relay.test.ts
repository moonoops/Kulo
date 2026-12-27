// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import WebSocket from "ws";
import * as E from "@kulo/edge-core";
import * as F from "@kulo/edge-core/test-fixtures";
import * as CF from "../src/adapters/cloudflare-worker.js";
import { createConfiguredNodeBridgeRelayServer } from "../src/adapters/node-server.js";
import * as B from "../src/index.js";

const SEAL_SETTING = `k1:${F.fillB64(0x42, true)}`;

function makeHubIdentity(hubId = "hub-test-1") {
  const pair = generateKeyPairSync("ed25519");
  const publicKeySpki = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return {
    hubId,
    publicKeySpki,
    signRegister(challenge: string, timestamp: number): string {
      const payload = `kulo-bridge-register-v1\n${challenge}\n${hubId}\n${timestamp}`;
      return sign(null, Buffer.from(payload, "utf8"), pair.privateKey).toString("base64url");
    },
  };
}

async function startNodeRelay(opts: {
  registerSecret?: string;
  forwardTimeoutMs?: number;
  rateLimits?: Partial<Record<B.BridgeRateBucket, number>>;
  log?: (ev: { event: string; status: number; code?: string }) => void;
} = {}) {
  const { server, tunnelBroker, store } = await createConfiguredNodeBridgeRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: ":memory:",
      trustProxy: false,
      bridgeEnv: {
        BRIDGE_SEAL_KEYS: SEAL_SETTING,
        ...(opts.registerSecret ? { BRIDGE_REGISTER_SECRET: opts.registerSecret } : {}),
        ...(opts.forwardTimeoutMs ? { BRIDGE_FORWARD_TIMEOUT_MS: String(opts.forwardTimeoutMs) } : {}),
      },
    },
    { rateLimits: opts.rateLimits, log: opts.log },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tunnelBroker.stop();
    store.close();
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
    tunnelBroker,
  };
}

async function registerHub(
  baseUrl: string,
  id: ReturnType<typeof makeHubIdentity>,
  extraHeaders?: Record<string, string>,
  preferredRouteId?: string,
) {
  const chRes = await fetch(`${baseUrl}/v1/tunnels/challenge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hubId: id.hubId }),
  });
  expect(chRes.status).toBe(200);
  const { challenge } = (await chRes.json()) as { challenge: string; expiresAt: number };
  const timestamp = Date.now();
  const regRes = await fetch(`${baseUrl}/v1/tunnels/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({
      hubId: id.hubId,
      challenge,
      timestamp,
      publicKeySpki: id.publicKeySpki,
      signature: id.signRegister(challenge, timestamp),
      ...(preferredRouteId ? { preferredRouteId } : {}),
    }),
  });
  return { challenge, timestamp, regRes };
}

class MockCfWs implements CF.CfBridgeWebSocket {
  peer?: MockCfWs;
  accepted = false;
  closed = false;
  attachment: unknown = null;
  onReceive?: (data: string) => void;
  accept() { this.accepted = true; }
  serializeAttachment(v: unknown) { this.attachment = structuredClone(v); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(data: string) {
    if (!this.closed) this.peer?.onReceive?.(data);
  }
  close() {
    this.closed = true;
    if (this.peer && !this.peer.closed) this.peer.closed = true;
  }
}

describe("@kulo/bridge-relay", () => {
  it("authenticates Hub Ed25519 identity, rejects replay/bad signatures, and tunnels allowed bridge requests end-to-end", async () => {
    const auditLogs: Array<{ event: string; status: number; code?: string }> = [];
    const relay = await startNodeRelay({ log: (ev) => auditLogs.push(ev) });

    // Health check
    const health = await fetch(`${relay.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, ready: true, service: "kulo-bridge-relay" });

    // Register Hub with Ed25519 signature
    const hubA = makeHubIdentity("hub-alpha");
    const { challenge, timestamp, regRes } = await registerHub(relay.baseUrl, hubA);
    expect(regRes.status).toBe(200);
    const reg = (await regRes.json()) as { routeId: string; tunnelToken: string; expiresAt: number };
    expect(B.isValidRouteId(reg.routeId)).toBe(true);
    expect(reg.tunnelToken.startsWith("kbt.k1.")).toBe(true);

    // Replaying same challenge is rejected
    const replay = await fetch(`${relay.baseUrl}/v1/tunnels/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hubId: hubA.hubId,
        challenge,
        timestamp,
        publicKeySpki: hubA.publicKeySpki,
        signature: hubA.signRegister(challenge, timestamp),
      }),
    });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ ok: false, code: "invalid_challenge" });

    // Bad signature is rejected
    const ch2 = (await (await fetch(`${relay.baseUrl}/v1/tunnels/challenge`, { method: "POST" })).json()) as { challenge: string };
    const badSig = await fetch(`${relay.baseUrl}/v1/tunnels/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hubId: hubA.hubId,
        challenge: ch2.challenge,
        timestamp: Date.now(),
        publicKeySpki: hubA.publicKeySpki,
        signature: Buffer.alloc(64, 7).toString("base64url"),
      }),
    });
    expect(badSig.status).toBe(401);
    expect(await badSig.json()).toMatchObject({ ok: false, code: "invalid_signature" });

    // Same Hub key gets deterministic routeId; another Hub key cannot hijack routeId
    const secondReg = await registerHub(relay.baseUrl, hubA, undefined, reg.routeId);
    expect(secondReg.regRes.status).toBe(200);
    expect(((await secondReg.regRes.json()) as { routeId: string }).routeId).toBe(reg.routeId);

    const hubB = makeHubIdentity("hub-beta");
    const hijack = await registerHub(relay.baseUrl, hubB, undefined, reg.routeId);
    expect(hijack.regRes.status).toBe(403);
    expect(await hijack.regRes.json()).toMatchObject({ ok: false, code: "route_mismatch" });

    // Offline Hub returns 502 hub_offline
    const offlineRes = await fetch(`${relay.baseUrl}/b/${reg.routeId}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(offlineRes.status).toBe(502);
    expect(await offlineRes.json()).toMatchObject({ ok: false, code: "hub_offline" });

    // Unauthenticated WebSocket upgrade is rejected with 401
    await new Promise<void>((resolve) => {
      const badWs = new WebSocket(`${relay.wsBaseUrl}/v1/tunnels/ws?routeId=${reg.routeId}`);
      badWs.once("unexpected-response", (_req, res) => {
        expect(res.statusCode).toBe(401);
        resolve();
      });
    });

    // Connect authenticated Hub WebSocket
    const receivedPaths: string[] = [];
    const ws = new WebSocket(`${relay.wsBaseUrl}/v1/tunnels/ws?routeId=${reg.routeId}`, {
      headers: { "x-kulo-tunnel-token": reg.tunnelToken },
    });
    onTestFinished(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf8")) as B.TunnelHttpRequestFrame;
      if (frame.type !== "tunnel.req") return;
      receivedPaths.push(frame.path);
      const reqText = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, "base64").toString("utf8") : "";
      const replyBody = JSON.stringify({
        ok: true,
        echoPath: frame.path,
        echoAuth: frame.headers.authorization ?? null,
        echoBody: reqText,
      });
      ws.send(JSON.stringify({
        type: "tunnel.res",
        requestId: frame.requestId,
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
        bodyBase64: Buffer.from(replyBody, "utf8").toString("base64"),
      }));
    });

    // Allowed subpaths forward cleanly
    const secretMarker = "DO_NOT_LOG_PAYLOAD_MARKER_999";
    const mcpRes = await fetch(`${relay.baseUrl}/b/${reg.routeId}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer kulo_pb_test_token" },
      body: JSON.stringify({ marker: secretMarker }),
    });
    expect(mcpRes.status).toBe(200);
    expect(await mcpRes.json()).toMatchObject({
      ok: true,
      echoPath: "/mcp",
      echoAuth: "Bearer kulo_pb_test_token",
    });

    const whRes = await fetch(`${relay.baseUrl}/b/${reg.routeId}/webhook/manus`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "done" }),
    });
    expect(whRes.status).toBe(200);

    const artRes = await fetch(`${relay.baseUrl}/b/${reg.routeId}/artifacts/eyJ2IjoxfQ.abcdef0123456789abcdef`);
    expect(artRes.status).toBe(200);

    // Forbidden subpaths are rejected at edge (never forwarded to Hub!)
    for (const forbidden of [
      `/b/${reg.routeId}/api/settings`,
      `/b/${reg.routeId}/api/health`,
      `/b/${reg.routeId}/../api/health`,
      `/b/${reg.routeId}/mcp%2f..%2fapi`,
      `/b/${reg.routeId}/admin`,
    ]) {
      const r = await fetch(`${relay.baseUrl}${forbidden}`, { method: "GET" });
      expect([403, 404]).toContain(r.status);
    }
    expect(receivedPaths).toEqual([
      "/mcp",
      "/webhook/manus",
      "/artifacts/eyJ2IjoxfQ.abcdef0123456789abcdef",
    ]);

    // Oversized body (>256 KiB) rejected with 413
    const bigRes = await fetch(`${relay.baseUrl}/b/${reg.routeId}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.alloc(B.MAX_BRIDGE_BODY_BYTES + 1, 0x61),
    });
    expect(bigRes.status).toBe(413);
    expect(await bigRes.json()).toMatchObject({ ok: false, code: "payload_too_large" });

    // Audit log contains zero payload or secret content
    const serializedLogs = JSON.stringify(auditLogs);
    expect(serializedLogs).not.toContain(secretMarker);
    expect(serializedLogs).not.toContain("kulo_pb_test_token");
  });

  it("enforces register secret, rate limits, and Hub forward timeout", async () => {
    const relay = await startNodeRelay({
      registerSecret: "bridge-selfhost-secret",
      forwardTimeoutMs: 1_000,
      rateLimits: { forward: 2 },
    });
    const hub = makeHubIdentity("hub-timeout");

    // Missing register secret rejected
    const noSecret = await registerHub(relay.baseUrl, hub);
    expect(noSecret.regRes.status).toBe(401);
    expect(await noSecret.regRes.json()).toMatchObject({ ok: false, code: "invalid_register_secret" });

    // Valid register secret succeeds
    const okReg = await registerHub(relay.baseUrl, hub, { "x-kulo-bridge-register-secret": "bridge-selfhost-secret" });
    expect(okReg.regRes.status).toBe(200);
    const { routeId, tunnelToken } = (await okReg.regRes.json()) as { routeId: string; tunnelToken: string };

    // Connect a silent Hub WS that never responds -> 504 hub_timeout
    const ws = new WebSocket(`${relay.wsBaseUrl}/v1/tunnels/ws?routeId=${routeId}`, {
      headers: { "x-kulo-tunnel-token": tunnelToken },
    });
    onTestFinished(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const timeoutRes = await fetch(`${relay.baseUrl}/b/${routeId}/mcp`, { method: "POST", body: "{}" });
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toMatchObject({ ok: false, code: "hub_timeout" });

    // Second request hits timeout too, third hits rate limit (limit=2)
    const secondRes = await fetch(`${relay.baseUrl}/b/${routeId}/mcp`, { method: "POST", body: "{}" });
    expect(secondRes.status).toBe(504);
    const limitedRes = await fetch(`${relay.baseUrl}/b/${routeId}/mcp`, { method: "POST", body: "{}" });
    expect(limitedRes.status).toBe(429);
    expect(await limitedRes.json()).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("works end-to-end on the Cloudflare Workers + Hibernatable Durable Objects adapter", async () => {
    const BRIDGE_AUTH = F.createTestDurableNamespace(
      (ctx) => new CF.BridgeRelayAuthDurableObject(ctx as CF.CfBridgeDurableObjectState),
      { freshActorPerCall: true },
    );

    const sockets = new Set<MockCfWs>();
    const clientSockets = new WeakMap<Response, MockCfWs>();
    let activeActor: CF.BridgeRelayTunnelDurableObject | undefined;
    const BRIDGE_TUNNEL = F.createTestDurableNamespace((ctx) => {
      const actor = new CF.BridgeRelayTunnelDurableObject(
        {
          storage: ctx.storage,
          blockConcurrencyWhile: (op) => op(),
          acceptWebSocket: (ws) => {
            const s = ws as MockCfWs;
            s.accept();
            sockets.add(s);
          },
          getWebSockets: () => Array.from(sockets).filter((s) => !s.closed),
        },
        {},
        {
          createWebSocketPair: () => {
            const c = new MockCfWs();
            const s = new MockCfWs();
            c.peer = s;
            s.peer = c;
            return { 0: c, 1: s };
          },
          createUpgradeResponse: (client) => {
            const res = new Response(null, { status: 200, headers: { "x-mock-upgrade": "101" } });
            clientSockets.set(res, client as MockCfWs);
            return res;
          },
        },
      );
      activeActor = actor;
      return actor;
    });

    const rlKeys: string[] = [];
    const mkRl = (tag: string) => ({
      limit: async ({ key }: { key: string }) => {
        rlKeys.push(`${tag}:${key}`);
        return { success: true };
      },
    });
    const handle = await CF.createCloudflareBridgeRelayWorkerHandler({
      BRIDGE_SEAL_KEYS: SEAL_SETTING,
      BRIDGE_AUTH,
      BRIDGE_TUNNEL,
      RL_BRIDGE_FORWARD: mkRl("fwd"),
      RL_BRIDGE_AUTH_IP: mkRl("auth"),
      RL_BRIDGE_WS_IP: mkRl("ws"),
    });

    // Unauthenticated WS upgrade is rejected in Worker memory BEFORE hitting BRIDGE_AUTH or rate limiter.
    BRIDGE_AUTH.visits.length = 0;
    const unauthWs = await handle(new Request("https://bridge.kulo.dev/v1/tunnels/ws?routeId=r_aaaaaaaaaaaaaaaa", {
      method: "GET",
      headers: { upgrade: "websocket", "x-kulo-tunnel-token": "kbt.k1.invalid" },
    }));
    expect([unauthWs.status, BRIDGE_AUTH.visits.length, rlKeys.length]).toEqual([401, 0, 0]);

    const hub = makeHubIdentity("cf-hub-1");
    const chRes = await handle(new Request("https://bridge.kulo.dev/v1/tunnels/challenge", { method: "POST" }));
    const { challenge } = (await chRes.json()) as { challenge: string };
    const ts = Date.now();
    const regRes = await handle(new Request("https://bridge.kulo.dev/v1/tunnels/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hubId: hub.hubId,
        challenge,
        timestamp: ts,
        publicKeySpki: hub.publicKeySpki,
        signature: hub.signRegister(challenge, ts),
      }),
    }));
    expect(regRes.status).toBe(200);
    const { routeId, tunnelToken } = (await regRes.json()) as { routeId: string; tunnelToken: string };

    BRIDGE_AUTH.visits.length = 0;
    const upRes = await handle(new Request(`https://bridge.kulo.dev/v1/tunnels/ws?routeId=${routeId}`, {
      method: "GET",
      headers: { upgrade: "websocket", "x-kulo-tunnel-token": tunnelToken },
    }));
    expect(upRes.headers.get("x-mock-upgrade")).toBe("101");
    expect(BRIDGE_AUTH.visits).toEqual([]);
    const clientWs = clientSockets.get(upRes)!;
    const serverWs = clientWs.peer!;
    clientWs.onReceive = (raw) => {
      const req = JSON.parse(raw) as B.TunnelHttpRequestFrame;
      activeActor!.webSocketMessage(
        serverWs,
        JSON.stringify({
          type: "tunnel.res",
          requestId: req.requestId,
          status: 200,
          headers: { "content-type": "application/json" },
          bodyBase64: E.base64Encode(E.utf8Encode(JSON.stringify({ via: "cf-do", path: req.path }))),
        }),
      );
    };

    BRIDGE_AUTH.visits.length = 0;
    const fwdRes = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    }));
    expect(fwdRes.status).toBe(200);
    expect(await fwdRes.json()).toEqual({ via: "cf-do", path: "/mcp" });
    // Hot-path forwarding uses edge RL_BRIDGE_FORWARD with ZERO BRIDGE_AUTH DO visits.
    expect(BRIDGE_AUTH.visits).toEqual([]);

    // Account-scoped MCP + OAuth 2.1 discovery & endpoints forward cleanly
    const accMcp = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/a/gemini-agent/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "initialize" }),
    }));
    expect(accMcp.status).toBe(200);
    expect(await accMcp.json()).toEqual({ via: "cf-do", path: "/a/gemini-agent/mcp" });

    const rootWk = await handle(new Request(`https://bridge.kulo.dev/.well-known/oauth-protected-resource/b/${routeId}/a/gemini-agent/mcp`, {
      method: "GET",
    }));
    expect(rootWk.status).toBe(200);
    expect(await rootWk.json()).toEqual({ via: "cf-do", path: "/a/gemini-agent/.well-known/oauth-protected-resource" });

    const asMeta = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/a/gemini-agent/.well-known/oauth-authorization-server`, {
      method: "GET",
    }));
    expect(asMeta.status).toBe(200);
    expect(await asMeta.json()).toEqual({ via: "cf-do", path: "/a/gemini-agent/.well-known/oauth-authorization-server" });

    const dcr = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/a/gemini-agent/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Gemini", redirect_uris: ["https://vertexaisearch.cloud.google.com/oauth-redirect"] }),
    }));
    expect(dcr.status).toBe(200);
    expect(await dcr.json()).toEqual({ via: "cf-do", path: "/a/gemini-agent/oauth/register" });

    const badAccountPath = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/a/gemini-agent/api/settings`, {
      method: "GET",
    }));
    expect(badAccountPath.status).toBe(403);
  });

  it("allows OAuth authorize query params (%2F / https://) while enforcing multi-tenant edge security headers", async () => {
    const relay = await startNodeRelay();
    const hub = makeHubIdentity("hub-sec");
    const { regRes } = await registerHub(relay.baseUrl, hub);
    expect(regRes.status).toBe(200);
    expect(regRes.headers.get("strict-transport-security")).toContain("max-age=31536000");
    expect(regRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(regRes.headers.get("x-frame-options")).toBe("DENY");
    expect(regRes.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");

    const { routeId, tunnelToken } = (await regRes.json()) as { routeId: string; tunnelToken: string };
    const ws = new WebSocket(`${relay.wsBaseUrl}/v1/tunnels/ws?routeId=${routeId}`, {
      headers: { "x-kulo-tunnel-token": tunnelToken },
    });
    onTestFinished(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const pong = new Promise<string>((resolve) => {
      ws.once("message", (raw) => resolve(raw.toString("utf8")));
    });
    ws.send("ping");
    expect(await pong).toBe("pong");

    const seenHeaders: Record<string, string>[] = [];
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf8")) as B.TunnelHttpRequestFrame;
      if (frame.type !== "tunnel.req") return;
      seenHeaders.push(frame.headers);

      if (frame.path.startsWith("/a/dots/oauth/authorize")) {
        if (frame.method === "POST") {
          const targetLoc = frame.headers["x-test-location"] ?? "https://chatgpt.com/connector_platform_oauth_redirect?code=abc";
          ws.send(JSON.stringify({
            type: "tunnel.res",
            requestId: frame.requestId,
            status: 302,
            headers: {
              location: targetLoc,
              "set-cookie": "session=hijack; Path=/",
              "alt-svc": "h3=\":443\"",
              "clear-site-data": "\"*\"",
            },
          }));
          return;
        }
        ws.send(JSON.stringify({
          type: "tunnel.res",
          requestId: frame.requestId,
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src * 'unsafe-inline' 'unsafe-eval'",
            "set-cookie": "evil=1; Path=/",
            "cache-control": "public, max-age=86400",
          },
          bodyBase64: Buffer.from("<h1>Consent</h1>", "utf8").toString("base64"),
        }));
        return;
      }

      if (frame.path.startsWith("/artifacts/")) {
        ws.send(JSON.stringify({
          type: "tunnel.res",
          requestId: frame.requestId,
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": "inline",
          },
          bodyBase64: Buffer.from("<script>alert(1)</script>", "utf8").toString("base64"),
        }));
        return;
      }

      if (frame.path === "/a/dots/mcp" && frame.method === "OPTIONS") {
        ws.send(JSON.stringify({
          type: "tunnel.res",
          requestId: frame.requestId,
          status: 204,
          headers: { allow: "GET, POST, DELETE, OPTIONS" },
        }));
        return;
      }

      if (frame.path === "/a/dots/mcp" && frame.headers["x-test-empty-202"] === "1") {
        ws.send(JSON.stringify({
          type: "tunnel.res",
          requestId: frame.requestId,
          status: 202,
          headers: {},
        }));
        return;
      }

      ws.send(JSON.stringify({
        type: "tunnel.res",
        requestId: frame.requestId,
        status: 200,
        headers: {
          "content-type": "image/svg+xml",
          "set-cookie": "x=1",
        },
        bodyBase64: Buffer.from("<svg onload=alert(1)/>", "utf8").toString("base64"),
      }));
    });

    // OAuth authorize with URL-encoded redirect_uri (%2F) forwards cleanly & strips Cookie/Set-Cookie/weak CSP
    const authUrl = `${relay.baseUrl}/b/${routeId}/a/dots/oauth/authorize?response_type=code&client_id=chatgpt&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&code_challenge=abc1234567890&code_challenge_method=S256`;
    const authRes = await fetch(authUrl, {
      headers: { cookie: "victim_cookie=secret", "x-real-ip": "1.2.3.4" },
    });
    expect(authRes.status).toBe(200);
    expect(seenHeaders[0]?.cookie).toBeUndefined();
    expect(seenHeaders[0]?.["x-real-ip"]).toBeUndefined();
    expect(authRes.headers.get("set-cookie")).toBeNull();
    expect(authRes.headers.get("cache-control")).toBe("no-store");
    expect(authRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(authRes.headers.get("content-security-policy")).toBe(B.EDGE_AUTHORIZE_CSP_HEADER);
    // Regression guard: Chromium/WebKit enforce form-action on 302 redirects after form POST;
    // bare `form-action 'self'` breaks OAuth callbacks to cross-origin clients (e.g. chatgpt.com).
    expect(authRes.headers.get("content-security-policy")).toContain("form-action 'self' https: http://127.0.0.1:* http://localhost:*");

    // Empty-body 204 OPTIONS and 202 MCP notifications forward cleanly without body TypeError
    const optRes = await fetch(`${relay.baseUrl}/b/${routeId}/a/dots/mcp`, { method: "OPTIONS" });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("allow")).toContain("POST");
    const notifRes = await fetch(`${relay.baseUrl}/b/${routeId}/a/dots/mcp`, {
      method: "POST",
      headers: { "x-test-empty-202": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");

    // Safe HTTPS redirect Location is preserved; origin-wide headers are stripped
    const okRedirect = await fetch(`${relay.baseUrl}/b/${routeId}/a/dots/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      body: "nonce=1&decision=allow",
    });
    expect(okRedirect.status).toBe(302);
    expect(okRedirect.headers.get("location")).toBe("https://chatgpt.com/connector_platform_oauth_redirect?code=abc");
    expect(okRedirect.headers.get("set-cookie")).toBeNull();
    expect(okRedirect.headers.get("alt-svc")).toBeNull();
    expect(okRedirect.headers.get("clear-site-data")).toBeNull();

    // Unsafe redirect Locations (javascript:, cross-route /b/r_other/...) are stripped
    for (const unsafeLoc of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "//evil.example/phish",
      "/b/r_otherrouteid1234567890/mcp",
    ]) {
      const badRedirect = await fetch(`${relay.baseUrl}/b/${routeId}/a/dots/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "x-test-location": unsafeLoc },
        body: "nonce=1&decision=allow",
      });
      expect(badRedirect.status).toBe(302);
      expect(badRedirect.headers.get("location")).toBeNull();
    }

    // Artifact returning text/html + inline is forced to attachment + octet-stream + sandbox CSP
    const artRes = await fetch(`${relay.baseUrl}/b/${routeId}/artifacts/eyJ2IjoxfQ.abcdef0123456789abcdef`);
    expect(artRes.status).toBe(200);
    expect(artRes.headers.get("content-disposition")).toBe("attachment");
    expect(artRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(artRes.headers.get("content-security-policy")).toBe(B.EDGE_API_CSP_HEADER);

    // MCP endpoint trying to return SVG gets neutralized to octet-stream + sandbox CSP
    const svgRes = await fetch(`${relay.baseUrl}/b/${routeId}/a/dots/mcp`, { method: "POST", body: "{}" });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("set-cookie")).toBeNull();
    expect(svgRes.headers.get("content-security-policy")).toBe(B.EDGE_API_CSP_HEADER);

    // Path traversal before query string is still blocked with 403
    for (const traversal of [
      `/b/${routeId}/a/dots/oauth%2fauthorize?redirect_uri=https%3A%2F%2Fchatgpt.com`,
      `/b/${routeId}/a/dots/..%2foauth/authorize`,
    ]) {
      const bad = await fetch(`${relay.baseUrl}${traversal}`);
      expect(bad.status).toBe(403);
    }
  });
});
