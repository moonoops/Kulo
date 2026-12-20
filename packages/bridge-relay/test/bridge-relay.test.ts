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

    const handle = await CF.createCloudflareBridgeRelayWorkerHandler({
      BRIDGE_SEAL_KEYS: SEAL_SETTING,
      BRIDGE_AUTH,
      BRIDGE_TUNNEL,
    });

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

    const upRes = await handle(new Request(`https://bridge.kulo.dev/v1/tunnels/ws?routeId=${routeId}`, {
      method: "GET",
      headers: { upgrade: "websocket", "x-kulo-tunnel-token": tunnelToken },
    }));
    expect(upRes.headers.get("x-mock-upgrade")).toBe("101");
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

    const fwdRes = await handle(new Request(`https://bridge.kulo.dev/b/${routeId}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    }));
    expect(fwdRes.status).toBe(200);
    expect(await fwdRes.json()).toEqual({ via: "cf-do", path: "/mcp" });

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
});
