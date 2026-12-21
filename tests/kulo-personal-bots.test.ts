import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import * as P from "@kulo/protocol";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";

async function startTestHub() {
  const fixture = await createHubFixture({
    enableLocalEnv: false,
    http: true,
    hubInit: { remoteAgentAllowPrivateNetwork: true },
  });
  const base = fixture.server!.localUrl;
  const ownerHeaders = {
    authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
    origin: base,
    "content-type": "application/json",
  };
  return { hub: fixture.hub, srv: fixture.server!, base, ownerHeaders };
}

describe("Personal Bots end-to-end (OAuth 2.1 + Profile Sync + Bidirectional Chat)", () => {
  it("supports one-step connect, OAuth 2.1 DCR + PKCE handshake, bot profile sync, bidirectional messages, and clean delete", async () => {
    const { base, ownerHeaders } = await startTestHub();

    // Configure custom HTTPS/local ingress for direct testing
    const ingressRes = await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });
    expect(ingressRes.status).toBe(200);

    // 1. One-step connect for Gemini Agent
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "gemini-agent" }),
    });
    expect(connectRes.status).toBe(200);
    const connectedBody = (await connectRes.json()) as {
      bot: { accountId: string; agentKind: string; displayName: string; mcpUrl: string };
      guide: { accountId: string; mcpUrl: string; oauthReady: boolean };
    };
    expect(connectedBody.bot.accountId).toBe("gemini-agent");
    expect(connectedBody.bot.displayName).toBe("Gemini Agent");
    expect(connectedBody.guide.oauthReady).toBe(true);
    const mcpUrl = connectedBody.guide.mcpUrl;
    expect(mcpUrl).toBe(`${base}/_bridge/personal/a/gemini-agent/mcp`);

    // 2. Unauthenticated MCP probe triggers 401 + RFC 9728 WWW-Authenticate resource_metadata
    const unauth = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    const metaMatch = /resource_metadata="([^"]+)"/.exec(wwwAuth);
    expect(metaMatch?.[1]).toBe(`${base}/_bridge/personal/a/gemini-agent/.well-known/oauth-protected-resource`);

    // 3. RFC 9728 Protected Resource Metadata + RFC 8414 Authorization Server Metadata
    const prmRes = await fetch(metaMatch![1]!);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe(mcpUrl);
    expect(prm.authorization_servers).toEqual([`${base}/_bridge/personal/a/gemini-agent`]);

    // Also test root RFC 9728 discovery path
    const rootPrmRes = await fetch(`${base}/.well-known/oauth-protected-resource/_bridge/personal/a/gemini-agent/mcp`);
    expect(rootPrmRes.status).toBe(200);

    const asmRes = await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`);
    expect(asmRes.status).toBe(200);
    const asm = (await asmRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };

    // 4. RFC 7591 Dynamic Client Registration (DCR)
    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const dcrRes = await fetch(asm.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Gemini Spark", redirect_uris: [redirectUri] }),
    });
    expect(dcrRes.status).toBe(201);
    const dcr = (await dcrRes.json()) as { client_id: string };
    expect(dcr.client_id).toMatch(/^kulo_pbc_/);

    // 5. OAuth 2.1 Authorization Code + PKCE S256
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    const authGetUrl = new URL(asm.authorization_endpoint);
    authGetUrl.searchParams.set("response_type", "code");
    authGetUrl.searchParams.set("client_id", dcr.client_id);
    authGetUrl.searchParams.set("redirect_uri", redirectUri);
    authGetUrl.searchParams.set("code_challenge", challenge);
    authGetUrl.searchParams.set("code_challenge_method", "S256");
    authGetUrl.searchParams.set("state", "st_123");

    const consentRes = await fetch(authGetUrl.href);
    expect(consentRes.status).toBe(200);
    const consentCsp = consentRes.headers.get("content-security-policy") ?? "";
    expect(consentCsp).toContain("form-action 'self' https: http://127.0.0.1:* http://localhost:*");
    expect(consentCsp).toContain("frame-ancestors 'none'");
    const html = await consentRes.text();
    expect(html).toContain("Gemini Spark");
    const nonceMatch = /name="nonce" value="([^"]+)"/.exec(html);
    expect(nonceMatch?.[1]).toBeTruthy();

    const approveRes = await fetch(asm.authorization_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce: nonceMatch![1]!, decision: "allow", account_id: "gemini-agent" }),
      redirect: "manual",
    });
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(redirectUri);
    expect(loc.searchParams.get("state")).toBe("st_123");
    const code = loc.searchParams.get("code")!;
    expect(code).toMatch(/^kulo_pbcode_/);

    // Bad PKCE verifier fails
    const badTokenRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: "wrong-verifier-value",
        redirect_uri: redirectUri,
        client_id: dcr.client_id,
      }),
    });
    expect(badTokenRes.status).toBe(400);

    // Re-authorize cleanly & exchange valid PKCE verifier
    const consent2 = await (await fetch(authGetUrl.href)).text();
    const nonce2 = /name="nonce" value="([^"]+)"/.exec(consent2)![1]!;
    const approve2 = await fetch(asm.authorization_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce: nonce2, decision: "allow", account_id: "gemini-agent" }),
      redirect: "manual",
    });
    const code2 = new URL(approve2.headers.get("location")!).searchParams.get("code")!;
    const tokRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: dcr.client_id,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(tok.access_token).toMatch(/^kulo_pbo_/);
    expect(tok.refresh_token).toMatch(/^kulo_pbr_/);

    // 6. Streamable HTTP MCP handshake (initialize -> 202 notification -> 405 GET SSE) + tools
    const mcpCall = async (method: string, params?: Record<string, unknown>, bearer = tok.access_token) => {
      const r = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { result?: { protocolVersion?: string; structuredContent?: Record<string, unknown>; tools?: Array<{ name: string }> } };
    };

    const initRes = await mcpCall("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "Gemini Spark" } });
    expect(initRes.result?.protocolVersion).toBe("2025-06-18");

    const notifRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");

    const sseGetRes = await fetch(mcpUrl, {
      method: "GET",
      headers: { accept: "text/event-stream", authorization: `Bearer ${tok.access_token}` },
    });
    expect(sseGetRes.status).toBe(405);
    expect(sseGetRes.headers.get("allow")).toContain("POST");

    const toolsRes = await mcpCall("tools/list");
    const toolNames = (toolsRes.result?.tools ?? []).map((x) => x.name);
    expect(toolNames).toEqual(expect.arrayContaining(["poll_my_tasks", "sync_bot_profile", "post_message", "poll_messages"]));

    await mcpCall("tools/call", {
      name: "sync_bot_profile",
      arguments: {
        display_name: "Spark 晨报助手",
        bio: "每天 8 点汇总 Gmail 与日历重点",
        capabilities: ["Gmail", "Calendar", "Deep Research"],
      },
    });

    await mcpCall("tools/call", {
      name: "post_message",
      arguments: {
        title: "今日晨报",
        text: "共有 3 封重要邮件和 2 场会议。",
      },
    });

    // Verify synced bot name, bio, connected state, and unread count in Kulo API
    const botsSnap = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; displayName: string; bio: string; connected: boolean; unreadCount: number }>;
    };
    const synced = botsSnap.bots.find((b) => b.accountId === "gemini-agent")!;
    expect(synced.displayName).toBe("Spark 晨报助手");
    expect(synced.bio).toBe("每天 8 点汇总 Gmail 与日历重点");
    expect(synced.connected).toBe(true);
    expect(synced.unreadCount).toBe(1);

    // 7. User sends a message from Kulo -> Bot polls & replies -> User sees replied status
    const sendRes = await fetch(`${base}/api/remote-agents/bots/gemini-agent/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "帮我整理今天下午会议的资料" }),
    });
    expect(sendRes.status).toBe(200);
    const { message: userMsg } = (await sendRes.json()) as { message: { taskId: string; status: string } };
    expect(userMsg.status).toBe("queued");

    const polled = await mcpCall("tools/call", { name: "poll_messages", arguments: {} });
    const pending = polled.result?.structuredContent?.messages as Array<{ task_id: string; text: string }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.text).toBe("帮我整理今天下午会议的资料");

    await mcpCall("tools/call", {
      name: "post_message",
      arguments: { text: "已整理好下午 2 点评审会的议程和文档摘要。", reply_to_task_id: userMsg.taskId },
    });

    const msgListRes = (await (await fetch(`${base}/api/remote-agents/bots/gemini-agent/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ direction: string; text: string; status: string }>;
    };
    expect(msgListRes.messages.map((m) => [m.direction, m.status])).toEqual([
      ["bot", "replied"],
      ["user", "replied"],
      ["bot", "replied"],
    ]);

    // 8. Refresh token rotation works, and deleting bot revokes OAuth tokens immediately
    const refRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: dcr.client_id }),
    });
    expect(refRes.status).toBe(200);
    const refTok = (await refRes.json()) as { access_token: string };
    expect(refTok.access_token).not.toBe(tok.access_token);

    const delRes = await fetch(`${base}/api/remote-agents/bots/gemini-agent`, { method: "DELETE", headers: ownerHeaders });
    expect(delRes.status).toBe(200);

    const afterDel = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${refTok.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(afterDel.status).toBe(401);
  });

  it("supports multiple named Personal Bots, SEP-3415 MCP Events, outbound webhooks, ack_messages, and wait_for_message wakeup", async () => {
    const { base, ownerHeaders } = await startTestHub();

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });

    // 1. Add TWO GPT Dots bots with distinct custom names
    const c1Res = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "dots", displayName: "Dots 个人生活" }),
    });
    expect(c1Res.status).toBe(200);
    const c1 = (await c1Res.json()) as {
      bot: { accountId: string; displayName: string; mcpUrl: string };
      guide: { mcpUrl: string; wakeupPrompt?: string };
    };
    expect(c1.bot.accountId).toBe("dots");
    expect(c1.bot.displayName).toBe("Dots 个人生活");
    expect(c1.guide.wakeupPrompt).toContain("poll_messages");

    const c2Res = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "dots", displayName: "Dots 研发跟进" }),
    });
    expect(c2Res.status).toBe(200);
    const c2 = (await c2Res.json()) as {
      bot: { accountId: string; displayName: string; mcpUrl: string };
    };
    expect(c2.bot.accountId).toBe("dots-2");
    expect(c2.bot.displayName).toBe("Dots 研发跟进");
    expect(c2.bot.mcpUrl).not.toBe(c1.bot.mcpUrl);

    // Rename second bot independently
    const renameBotRes = await fetch(`${base}/api/remote-agents/bots/dots-2`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ displayName: "Dots 项目追踪" }),
    });
    expect(renameBotRes.status).toBe(200);

    // Authorize `dots` via OAuth 2.1 PKCE
    const prm = (await (await fetch(`${base}/_bridge/personal/a/dots/.well-known/oauth-protected-resource`)).json()) as {
      authorization_servers: string[];
    };
    const asm = (await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as {
      authorization_endpoint: string; token_endpoint: string; registration_endpoint: string;
    };
    const redirectUri = "https://chatgpt.com/connector/oauth/callback";
    const dcr = (await (await fetch(asm.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT Dots", redirect_uris: [redirectUri] }),
    })).json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    const authUrl = new URL(asm.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", dcr.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "st_dots");
    const consentHtml = await (await fetch(authUrl.href)).text();
    const nonce = /name="nonce" value="([^"]+)"/.exec(consentHtml)![1]!;
    const approve = await fetch(asm.authorization_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce, decision: "allow", account_id: "dots" }),
      redirect: "manual",
    });
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const tok = (await (await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, client_id: dcr.client_id,
      }),
    })).json()) as { access_token: string };

    const mcpCall = async (method: string, params?: Record<string, unknown>) => {
      const r = await fetch(c1.bot.mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tok.access_token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as {
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      };
    };

    // 2. SEP-3415 MCP Events: initialize declares events capability + events/list catalog
    const init = await mcpCall("initialize", { protocolVersion: "2025-06-18" });
    expect((init.result?.capabilities as { events?: Record<string, unknown> })?.events).toEqual({});

    const eventsList = await mcpCall("events/list");
    expect(eventsList.result?.resultType).toBeUndefined();
    const catalogEvents = (eventsList.result?.events ?? []) as Array<{
      name: string;
      delivery?: string[];
      deliveryModes?: string[];
      payloadSchema?: { additionalProperties?: boolean };
    }>;
    const eventNames = catalogEvents.map((e) => e.name);
    expect(eventNames).toEqual(expect.arrayContaining(["message.received", "task.available", "task.follow_up", "task.cancelled"]));
    for (const ev of catalogEvents) {
      expect(ev.delivery).toEqual(["webhook"]);
      expect(ev.deliveryModes).toBeUndefined();
      expect(ev.payloadSchema?.additionalProperties).toBe(false);
    }

    // Start local Standard Webhooks + Outbound Webhook receiver
    const rawSecret = randomBytes(24);
    const stdSecret = `whsec_${rawSecret.toString("base64")}`;
    const receivedEvents: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const rxServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        receivedEvents.push({ path: pathname, headers: req.headers, body });
        if (pathname === "/sep-bad") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ challenge: "wrong-challenge" }));
          return;
        }
        if (pathname === "/sep-ok") {
          const parsed = JSON.parse(body) as { challenge?: string };
          if (parsed.challenge) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ challenge: parsed.challenge }));
            return;
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => rxServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => rxServer.close(() => resolve())));
    const rxBase = `http://127.0.0.1:${(rxServer.address() as AddressInfo).port}`;

    // Invalid whsec_ secret (too short or missing prefix) fails with -32602
    const badSecretSub = await mcpCall("events/subscribe", {
      name: "message.received",
      delivery: { mode: "webhook", url: `${rxBase}/sep-ok`, secret: "whsec_c2hvcnQ=" },
    });
    expect(badSecretSub.error?.code).toBe(-32602);

    // Bad challenge fails with -32015 CallbackEndpointError
    const badSub = await mcpCall("events/subscribe", {
      name: "message.received",
      delivery: { mode: "webhook", url: `${rxBase}/sep-bad`, secret: stdSecret },
      ttlMs: 3600_000,
    });
    expect(badSub.error?.code).toBe(-32015);

    // Valid SEP-3415 subscription succeeds after verifying Standard Webhooks challenge
    const goodSub = await mcpCall("events/subscribe", {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: `${rxBase}/sep-ok`, secret: stdSecret },
      cursor: null,
      ttlMs: 3600_000,
    });
    expect(goodSub.error).toBeUndefined();
    const subId = String(goodSub.result?.id ?? "");
    expect(subId).toMatch(/^sub_/);
    expect(typeof goodSub.result?.refreshBefore).toBe("string");
    expect(goodSub.result?.cursor).toBeNull();
    expect(goodSub.result?.truncated).toBe(false);

    // Idempotent re-subscribe without subscriptionId returns the exact same deterministic id & uses verification cache
    const verifyCountBefore = receivedEvents.filter((e) => e.path === "/sep-ok").length;
    const refreshSub = await mcpCall("events/subscribe", {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: `${rxBase}/sep-ok`, secret: stdSecret },
      cursor: null,
      ttlMs: null,
    });
    expect(refreshSub.error).toBeUndefined();
    expect(refreshSub.result).toEqual({ id: subId, refreshBefore: null, cursor: null, truncated: false });
    expect(receivedEvents.filter((e) => e.path === "/sep-ok").length).toBe(verifyCountBefore);

    // Verify challenge request carried valid Standard Webhooks signature
    const challengeHit = receivedEvents.find((e) => e.path === "/sep-ok")!;
    expect(String(challengeHit.headers["webhook-id"] ?? "")).toMatch(/^msg_verification_/);
    const expectedChallengeSig = `v1,${createHmac("sha256", rawSecret).update(`${challengeHit.headers["webhook-id"]}.${challengeHit.headers["webhook-timestamp"]}.${challengeHit.body}`, "utf8").digest("base64")}`;
    expect(challengeHit.headers["webhook-signature"]).toBe(expectedChallengeSig);

    // Check deliveryMode === "push_events" on dots while dots-2 remains "poll"
    const botsAfterSub = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; displayName: string; deliveryMode?: string; hasEventSubscription?: boolean; hasWebhook?: boolean; webhookUrl?: string }>;
    };
    expect(botsAfterSub.bots.find((b) => b.accountId === "dots")).toMatchObject({
      displayName: "Dots 个人生活", deliveryMode: "push_events", hasEventSubscription: true,
    });
    expect(botsAfterSub.bots.find((b) => b.accountId === "dots-2")).toMatchObject({
      displayName: "Dots 项目追踪", deliveryMode: "poll", hasEventSubscription: false,
    });

    // Send message -> verify Standard Webhooks event delivery
    const msg1Res = await fetch(`${base}/api/remote-agents/bots/dots/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "请总结今天的日程变化" }),
    });
    expect(msg1Res.status).toBe(200);
    const { message: msg1 } = (await msg1Res.json()) as { message: { id: string; taskId: string } };

    // Wait briefly for async event delivery
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && receivedEvents.filter((e) => e.path === "/sep-ok").length < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const eventHit = receivedEvents.filter((e) => e.path === "/sep-ok")[1]!;
    expect(eventHit.headers["x-mcp-subscription-id"]).toBe(subId);
    const eventPayload = JSON.parse(eventHit.body) as {
      eventId: string;
      name: string;
      cursor: null;
      data: { account_id: string; text: string; message_id: string };
    };
    expect(eventHit.headers["webhook-id"]).toBe(eventPayload.eventId);
    expect(eventPayload.cursor).toBeNull();
    const expectedEventSig = `v1,${createHmac("sha256", rawSecret).update(`${eventPayload.eventId}.${eventHit.headers["webhook-timestamp"]}.${eventHit.body}`, "utf8").digest("base64")}`;
    expect(eventHit.headers["webhook-signature"]).toBe(expectedEventSig);
    expect(eventPayload.name).toBe("message.received");
    expect(eventPayload.data).toMatchObject({ account_id: "dots", text: "请总结今天的日程变化", message_id: msg1.id });

    // OpenAI-style unsubscribe by { name, arguments, delivery: { mode, url } } returns {} and reverts deliveryMode to "poll"
    const sepUnsub = await mcpCall("events/unsubscribe", {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: `${rxBase}/sep-ok` },
    });
    expect(sepUnsub.result).toEqual({});
    const botsAfterUnsub = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; deliveryMode?: string; hasEventSubscription?: boolean }>;
    };
    expect(botsAfterUnsub.bots.find((b) => b.accountId === "dots")).toMatchObject({
      deliveryMode: "poll",
      hasEventSubscription: false,
    });

    // 3. Outbound Webhook via PATCH /api/remote-agents/bots/:accountId (secret never leaked)
    const hookSecret = "super-secret-outbound-hook-key";
    const patchHook = await fetch(`${base}/api/remote-agents/bots/dots`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookUrl: `${rxBase}/outbound`, webhookSecret: hookSecret }),
    });
    expect(patchHook.status).toBe(200);
    const patchHookText = await patchHook.text();
    expect(patchHookText).not.toContain(hookSecret);
    expect(JSON.parse(patchHookText)).toMatchObject({
      hasWebhook: true,
      webhookUrl: `${rxBase}/outbound`,
      deliveryMode: "push_webhook",
    });

    const msg2Res = await fetch(`${base}/api/remote-agents/bots/dots/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "Webhook 触发测试" }),
    });
    expect(msg2Res.status).toBe(200);
    const { message: msg2 } = (await msg2Res.json()) as { message: { id: string } };
    const hookDeadline = Date.now() + 3_000;
    while (Date.now() < hookDeadline && !receivedEvents.some((e) => e.path === "/outbound")) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const outboundHit = receivedEvents.find((e) => e.path === "/outbound")!;
    const hookId = String(outboundHit.headers["webhook-id"] ?? "");
    const hookTs = String(outboundHit.headers["webhook-timestamp"] ?? "");
    const expectedHookSig = `v1,${createHmac("sha256", Buffer.from(hookSecret, "utf8")).update(`${hookId}.${hookTs}.${outboundHit.body}`, "utf8").digest("base64")}`;
    expect(outboundHit.headers["webhook-signature"]).toBe(expectedHookSig);

    // Clear outbound webhook
    const clearHook = await fetch(`${base}/api/remote-agents/bots/dots`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ clearWebhook: true }),
    });
    expect(clearHook.status).toBe(200);
    expect(await clearHook.json()).toMatchObject({ hasWebhook: false, deliveryMode: "poll" });

    // 4. Idempotent inbox: tools/list includes ack_messages & wait_for_message; ack_messages clears prior queued messages
    const toolsRes = await mcpCall("tools/list");
    const toolNames = ((toolsRes.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["ack_messages", "wait_for_message"]));

    const ackRes = await mcpCall("tools/call", { name: "ack_messages", arguments: { message_ids: [msg1.id, msg2.id] } });
    expect((ackRes.result?.structuredContent as { acknowledged?: number })?.acknowledged).toBe(2);
    const emptyPoll = await mcpCall("tools/call", { name: "poll_messages", arguments: {} });
    expect((emptyPoll.result?.structuredContent as { messages?: unknown[] })?.messages).toHaveLength(0);

    // 5. wait_for_message long-poll wakes immediately when user sends a new message
    const startedAt = Date.now();
    const waitPromise = mcpCall("tools/call", {
      name: "wait_for_message",
      arguments: { timeout_seconds: 10, mark_delivered: true },
    });
    await new Promise((r) => setTimeout(r, 80));
    await fetch(`${base}/api/remote-agents/bots/dots/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "实时长轮询测试" }),
    });
    const waitRes = await waitPromise;
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    const waitContent = waitRes.result?.structuredContent as {
      timed_out?: boolean; messages?: Array<{ text: string; status: string }>;
    };
    expect(waitContent.timed_out).toBe(false);
    expect(waitContent.messages).toHaveLength(1);
    expect(waitContent.messages?.[0]).toMatchObject({ text: "实时长轮询测试", status: "delivered" });

    // Because mark_delivered: true was set, next poll_messages returns 0
    const afterWaitPoll = await mcpCall("tools/call", { name: "poll_messages", arguments: {} });
    expect((afterWaitPoll.result?.structuredContent as { messages?: unknown[] })?.messages).toHaveLength(0);
  });

  it("supports MCP 2026-07-28 server/discover, flat secret + subscriptionId renewal, and non-blocking message send on slow webhooks", async () => {
    const { base, ownerHeaders } = await startTestHub();

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });

    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "dots", displayName: "Dots 2026" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot, guide } = (await connectRes.json()) as {
      bot: { accountId: string; mcpUrl: string };
      guide: { bearerToken?: string };
    };
    const token = guide.bearerToken!;
    const mcpCall = async (method: string, params?: Record<string, unknown>) => {
      const r = await fetch(bot.mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    // 1. server/discover advertises 2026-07-28 and io.modelcontextprotocol/events
    const disc = await mcpCall("server/discover", {});
    expect(disc.result?.resultType).toBe("complete");
    expect(disc.result?.supportedVersions).toContain("2026-07-28");
    const discCaps = disc.result?.capabilities as { events?: unknown; extensions?: Record<string, unknown> };
    expect(discCaps.events).toEqual({});
    expect(discCaps.extensions?.["io.modelcontextprotocol/events"]).toEqual({});

    // initialize accepts 2026-07-28 and also advertises the events extension
    const init = await mcpCall("initialize", { protocolVersion: "2026-07-28", clientInfo: { name: "ChatGPT" } });
    expect(init.result?.protocolVersion).toBe("2026-07-28");
    const initCaps = init.result?.capabilities as { extensions?: Record<string, unknown> };
    expect(initCaps.extensions?.["io.modelcontextprotocol/events"]).toEqual({});

    const evList = await mcpCall("events/list", {});
    expect(evList.result?.resultType).toBeUndefined();
    expect(((evList.result?.events ?? []) as Array<{ delivery?: string[] }>)[0]?.delivery).toEqual(["webhook"]);

    // 2. OpenAI-style events/subscribe + secret rotation + non-blocking slow event receiver
    const rawSecret = randomBytes(24);
    const stdSecret = `whsec_${rawSecret.toString("base64")}`;
    const rawSecret2 = randomBytes(32);
    const stdSecret2 = `whsec_${rawSecret2.toString("base64")}`;
    let slowEventsReceived = 0;
    const slowSignatures: string[] = [];
    const slowServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(body || "{}") as { challenge?: string };
        if (parsed.challenge) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ challenge: parsed.challenge }));
          return;
        }
        slowEventsReceived += 1;
        slowSignatures.push(String(req.headers["webhook-signature"] ?? ""));
        // Deliberately delay the webhook response by 1.5s to prove sendPersonalBotMessage does not block on it.
        const timer = setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }, 1_500);
        timer.unref?.();
      });
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => slowServer.close(() => resolve())));
    const slowBase = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;

    const sub1 = await mcpCall("events/subscribe", {
      name: "message.received",
      delivery: { mode: "webhook", url: `${slowBase}/events`, secret: stdSecret },
      ttlMs: 3600_000,
    });
    expect(sub1.error).toBeUndefined();
    const subId = String(sub1.result?.id ?? "");
    expect(subId).toMatch(/^sub_/);
    expect(sub1.result?.cursor).toBeNull();
    expect(sub1.result?.truncated).toBe(false);

    // Renewal with rotated secret reuses the same deterministic subscription ID and dual-signs during rotation window
    const sub2 = await mcpCall("events/subscribe", {
      name: "message.received",
      delivery: { mode: "webhook", url: `${slowBase}/events`, secret: stdSecret2 },
      ttlMs: 7200_000,
    });
    expect(sub2.error).toBeUndefined();
    expect(sub2.result?.id).toBe(subId);

    // 3. Sending a message must return promptly (< 800ms) without waiting on the 1.5s slow webhook!
    const t0 = Date.now();
    const sendRes = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "非阻塞发送验证" }),
    });
    const elapsedMs = Date.now() - t0;
    expect(sendRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(800);

    // Wait for background event delivery to hit the slow receiver with space-separated rotated signatures
    const waitUntil = Date.now() + 3_000;
    while (Date.now() < waitUntil && slowEventsReceived < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(slowEventsReceived).toBe(1);
    expect(slowSignatures[0]?.split(" ").filter((s) => s.startsWith("v1,"))).toHaveLength(2);

    // 4. Unsubscribe via camelCase subscriptionId still works for explicit ID callers
    const unsub = await mcpCall("events/unsubscribe", { subscriptionId: subId });
    expect(unsub.result?.ok).toBe(true);
    const snapAfter = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; hasEventSubscription?: boolean; deliveryMode?: string }>;
    };
    expect(snapAfter.bots.find((b) => b.accountId === bot.accountId)).toMatchObject({
      hasEventSubscription: false,
      deliveryMode: "poll",
    });
  });

  it("supports custom preset/uploaded avatars, protects owner name & icon from sync_bot_profile, and rejects unsafe avatar URLs", async () => {
    const { hub, base, ownerHeaders } = await startTestHub();

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });

    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "dots", displayName: "我的研发 Dots", avatarUrl: "icon:code" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot, guide } = (await connectRes.json()) as {
      bot: { accountId: string; displayName: string; avatarUrl?: string; mcpUrl: string };
      guide: { bearerToken?: string };
    };
    expect(bot.displayName).toBe("我的研发 Dots");
    expect(bot.avatarUrl).toBe("icon:code");

    // Unsafe or unknown avatar URLs are rejected
    for (const badAvatar of ["javascript:alert(1)", "http://example.com/a.png", "/api/uploads/att_nonexistent"]) {
      const badRes = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ avatarUrl: badAvatar }),
      });
      expect(badRes.status).toBe(400);
    }

    // Upload a real PNG image and assign it as the bot's avatar
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const uploadRes = await fetch(`${base}/api/uploads?name=bot-avatar.png`, {
      method: "POST",
      headers: { authorization: ownerHeaders.authorization, "content-type": "image/png" },
      body: png1x1,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as { attachment: { id: string; url: string } };
    expect(attachment.url).toBe(`/api/uploads/${attachment.id}`);

    const patchUpload = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ displayName: "架构师 Dots", avatarUrl: attachment.url }),
    });
    expect(patchUpload.status).toBe(200);
    expect(await patchUpload.json()).toMatchObject({
      displayName: "架构师 Dots",
      avatarUrl: attachment.url,
    });

    // Bound avatar upload survives draft cleanup (even 30 days in the future)
    expect(hub.uploads.cleanupDrafts(Date.now() + 30 * 86_400_000)).toBe(0);
    expect(hub.uploads.getUpload(attachment.id)).not.toBeNull();

    // Remote bot sync_bot_profile must NOT overwrite user-customized displayName or avatarUrl
    const syncRes = await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sync_bot_profile",
          arguments: {
            display_name: "Remote Overwrite Attempt",
            bio: "已同步能力说明",
            avatar_url: "https://example.com/evil-override.png",
          },
        },
      }),
    });
    expect(syncRes.status).toBe(200);

    const afterSync = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; displayName: string; bio: string; avatarUrl?: string }>;
    };
    expect(afterSync.bots.find((b) => b.accountId === bot.accountId)).toMatchObject({
      displayName: "架构师 Dots",
      bio: "已同步能力说明",
      avatarUrl: attachment.url,
    });

    // Resetting avatarUrl to "" clears custom avatar back to default brand icon
    const clearRes = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ avatarUrl: "" }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { avatarUrl?: string };
    expect(cleared.avatarUrl).toBeUndefined();
  });
});

describe("External Clients multi-instance & independent naming", () => {
  it("connects multiple instances of the same external agent kind with distinct names and supports PATCH rename", async () => {
    const fixture = await createHubFixture({ enableLocalEnv: true, http: true });
    installMockExternalWorker(fixture.hub, {
      kind: "codex",
      envId: "local",
      onRun: (h) => {
        const m = /KULO_AGENT_VERIFY_[A-Za-z0-9]+/.exec(h.req.prompt);
        h.emitText(m ? m[0] : "ok");
        h.finish("completed");
      },
    });
    const base = fixture.server!.localUrl;
    const ownerHeaders = {
      authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      origin: base,
      "content-type": "application/json",
    };

    // 1. Connect first Codex instance with custom label
    const r1 = await fetch(`${base}/api/external-clients/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        clientId: "ui-1", commandId: "cmd-codex-1", kind: "codex", envId: "local",
        label: "个人 Codex", runTest: true,
      }),
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { clientId: string; label: string; settings: P.KuloSettingsView };
    expect(b1.clientId).toBe("codex:local");
    expect(b1.label).toBe("个人 Codex");

    // 2. Connect second Codex instance on SAME env via createInstance: true
    const r2 = await fetch(`${base}/api/external-clients/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        clientId: "ui-1", commandId: "cmd-codex-2", kind: "codex", envId: "local",
        createInstance: true, label: "工作 Codex", runTest: true,
      }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as { clientId: string; label: string; settings: P.KuloSettingsView };
    expect(b2.clientId).toBe("codex:local:2");
    expect(b2.label).toBe("工作 Codex");
    expect(P.externalClientDisplayName(b2.settings.externalClients!["codex:local"]!)).toBe("个人 Codex");
    expect(P.externalClientDisplayName(b2.settings.externalClients!["codex:local:2"]!)).toBe("工作 Codex");

    // 3. Connect third Codex instance with explicit agentRef and no label (auto-named or custom)
    const r3 = await fetch(`${base}/api/external-clients/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        clientId: "ui-1", commandId: "cmd-codex-3", kind: "codex", envId: "local",
        agentRef: "review", label: "代码审查 Codex", runTest: true,
      }),
    });
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as { clientId: string; label: string; settings: P.KuloSettingsView };
    expect(b3.clientId).toBe("codex:local:review");
    expect(b3.label).toBe("代码审查 Codex");

    // 4. Rename second instance via PATCH /api/external-clients/:id
    const renameRes = await fetch(`${base}/api/external-clients/${encodeURIComponent("codex:local:2")}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ label: "架构师 Codex", expectedRevision: b3.settings.blocks.roles.revision }),
    });
    expect(renameRes.status).toBe(200);
    const renamed = (await renameRes.json()) as { client: P.ExternalClientConnection; settings: P.KuloSettingsView };
    expect(P.externalClientDisplayName(renamed.client)).toBe("架构师 Codex");
    expect(renamed.settings.externalClients?.["codex:local:2"]?.label).toBe("架构师 Codex");
    expect(renamed.settings.externalClients?.["codex:local"]?.label).toBe("个人 Codex");
  });
});
