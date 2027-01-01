import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as P from "@kulo/protocol";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { handleRemoteAgentApiRoutes } from "../packages/hub/src/http/agent-bridge-routes.js";
import {
  hasPersonalAccess,
  resolveHttpRequestOrigin,
  resolveHubRequestAuthority,
  type HubAuthorityDevices,
  type HubRequestAuthority,
} from "../packages/hub/src/http/authority.js";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";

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

    // 1. One-step connect for Gemini Agent (receive-only)
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "gemini-agent" }),
    });
    expect(connectRes.status).toBe(200);
    const connectedBody = (await connectRes.json()) as {
      bot: { accountId: string; agentKind: string; displayName: string; mcpUrl: string; deliveryMode?: string };
      guide: { accountId: string; mcpUrl: string; oauthReady: boolean; wakeupPrompt?: string };
    };
    expect(connectedBody.bot.accountId).toBe("gemini-agent");
    expect(connectedBody.bot.displayName).toBe("Gemini Agent");
    expect(connectedBody.bot.deliveryMode).toBe("receive_only");
    expect(connectedBody.guide.oauthReady).toBe(true);
    expect(connectedBody.guide.wakeupPrompt).toBeUndefined();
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

    // 5b. Object.prototype client_id keys must never crash GET /oauth/authorize or POST /oauth/token
    for (const protoClientId of ["toString", "constructor", "valueOf", "__proto__"]) {
      const protoAuthUrl = new URL(asm.authorization_endpoint);
      protoAuthUrl.searchParams.set("response_type", "code");
      protoAuthUrl.searchParams.set("client_id", protoClientId);
      protoAuthUrl.searchParams.set("redirect_uri", "https://example.com/cb");
      protoAuthUrl.searchParams.set("code_challenge", challenge);
      protoAuthUrl.searchParams.set("code_challenge_method", "S256");
      const protoRes = await fetch(protoAuthUrl.href);
      expect(protoRes.status).toBe(400);
    }

    // 5c. Confidential client (client_secret_post) cannot bypass client_secret by omitting client_id
    const confDcrRes = await fetch(asm.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential Spark",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "client_secret_post",
      }),
    });
    expect(confDcrRes.status).toBe(201);
    const confDcr = (await confDcrRes.json()) as { client_id: string; client_secret: string };
    expect(confDcr.client_secret).toMatch(/^kulo_pbs_/);

    const confAuthUrl = new URL(asm.authorization_endpoint);
    confAuthUrl.searchParams.set("response_type", "code");
    confAuthUrl.searchParams.set("client_id", confDcr.client_id);
    confAuthUrl.searchParams.set("redirect_uri", redirectUri);
    confAuthUrl.searchParams.set("code_challenge", challenge);
    confAuthUrl.searchParams.set("code_challenge_method", "S256");
    const confNonce = /name="nonce" value="([^"]+)"/.exec(await (await fetch(confAuthUrl.href)).text())![1]!;
    const confApprove = await fetch(asm.authorization_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce: confNonce, decision: "allow", account_id: "gemini-agent" }),
      redirect: "manual",
    });
    const confCode = new URL(confApprove.headers.get("location")!).searchParams.get("code")!;

    // Omitting client_id & client_secret on authorization_code must return 401 invalid_client
    const omitCodeRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: confCode, code_verifier: verifier, redirect_uri: redirectUri }),
    });
    expect(omitCodeRes.status).toBe(401);
    expect(await omitCodeRes.json()).toMatchObject({ error: "invalid_client" });

    // Substituting a public client_id on a confidential client's code must also return 401 invalid_client
    const swapCodeRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: confCode, code_verifier: verifier, redirect_uri: redirectUri, client_id: dcr.client_id,
      }),
    });
    expect(swapCodeRes.status).toBe(401);

    // Authenticating properly with client_id + client_secret succeeds
    const confTokRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: confCode,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: confDcr.client_id,
        client_secret: confDcr.client_secret,
      }),
    });
    expect(confTokRes.status).toBe(200);
    const confTok = (await confTokRes.json()) as { access_token: string; refresh_token: string };

    // Omitting client_id & client_secret on refresh_token must return 401 invalid_client (without revoking token)
    const omitRefreshRes = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: confTok.refresh_token }),
    });
    expect(omitRefreshRes.status).toBe(401);
    expect(await omitRefreshRes.json()).toMatchObject({ error: "invalid_client" });

    // Valid client_id + client_secret on refresh_token succeeds
    const confRefreshOk = await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: confTok.refresh_token,
        client_id: confDcr.client_id,
        client_secret: confDcr.client_secret,
      }),
    });
    expect(confRefreshOk.status).toBe(200);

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
    expect(toolNames).toEqual(["sync_bot_profile", "post_message"]);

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

    // Verify synced bot name, bio, connected state, receive_only deliveryMode, and unread count in Kulo API
    const botsSnap = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; displayName: string; bio: string; connected: boolean; unreadCount: number; deliveryMode?: string }>;
    };
    const synced = botsSnap.bots.find((b) => b.accountId === "gemini-agent")!;
    expect(synced.displayName).toBe("Spark 晨报助手");
    expect(synced.bio).toBe("每天 8 点汇总 Gmail 与日历重点");
    expect(synced.connected).toBe(true);
    expect(synced.deliveryMode).toBe("receive_only");
    expect(synced.unreadCount).toBe(1);

    // 7. Receive-only Gemini Agent rejects outbound messages & outbound webhook config from Kulo
    const sendRes = await fetch(`${base}/api/remote-agents/bots/gemini-agent/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "帮我整理今天下午会议的资料" }),
    });
    expect(sendRes.status).toBe(400);
    expect(await sendRes.json()).toMatchObject({ code: "bridge_receive_only" });

    const hookRes = await fetch(`${base}/api/remote-agents/bots/gemini-agent`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookUrl: `${base}/unused` }),
    });
    expect(hookRes.status).toBe(400);
    expect(await hookRes.json()).toMatchObject({ code: "bridge_receive_only" });

    const msgListRes = (await (await fetch(`${base}/api/remote-agents/bots/gemini-agent/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ direction: string; text: string; status: string }>;
    };
    expect(msgListRes.messages.map((m) => [m.direction, m.status])).toEqual([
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

  it("supports Grok Bot live two-way messaging via official Standard Webhooks (with retry, push status, and MCP reply)", async () => {
    const { base, ownerHeaders } = await startTestHub();

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });

    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "grok-bot", displayName: "我的 Grok" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot, guide } = (await connectRes.json()) as {
      bot: { accountId: string; mcpUrl: string; deliveryMode?: string };
      guide: { bearerToken?: string; wakeupPrompt?: string };
    };
    expect(bot.accountId).toBe("grok-bot");
    expect(guide.wakeupPrompt).toContain("Webhook");
    expect(guide.wakeupPrompt).toContain("POST URL");
    expect(guide.wakeupPrompt).not.toContain("每 5 分钟");

    const rawKey = randomBytes(32);
    const grokSecret = `whsec_${rawKey.toString("base64")}`;
    let webhookMode: "flaky_once" | "unauthorized" = "flaky_once";
    let attempts = 0;
    const hits: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
    const grokServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        attempts += 1;
        const body = Buffer.concat(chunks).toString("utf8");
        if (webhookMode === "unauthorized") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_signature" }));
          return;
        }
        if (attempts === 1) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporary_gateway_error" }));
          return;
        }
        hits.push({ headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
      });
    });
    await new Promise<void>((resolve) => grokServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => grokServer.close(() => resolve())));
    const grokWebhookUrl = `http://127.0.0.1:${(grokServer.address() as AddressInfo).port}/grok/webhook`;

    const patchRes = await fetch(`${base}/api/remote-agents/bots/grok-bot`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookUrl: grokWebhookUrl, webhookSecret: grokSecret }),
    });
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain(grokSecret);
    expect(JSON.parse(patchText)).toMatchObject({
      hasWebhook: true,
      webhookUrl: grokWebhookUrl,
      deliveryMode: "push_webhook",
    });

    // Send a message from Kulo -> retries transient 502, verifies Standard Webhooks whsec_ HMAC signature
    const sendRes = await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "帮我查一下 X 上今天的 AI 热榜" }),
    });
    expect(sendRes.status).toBe(200);
    const { message: userMsg } = (await sendRes.json()) as { message: { id: string; taskId: string; status: string } };
    expect(userMsg.status).toBe("queued");

    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && hits.length < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(attempts).toBe(2);
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    const whId = String(hit.headers["webhook-id"] ?? "");
    const whTs = String(hit.headers["webhook-timestamp"] ?? "");
    const expectedSig = `v1,${createHmac("sha256", rawKey).update(`${whId}.${whTs}.${hit.body}`, "utf8").digest("base64")}`;
    expect(hit.headers["webhook-signature"]).toBe(expectedSig);
    expect(JSON.parse(hit.body)).toMatchObject({
      event: "message.received",
      message_id: userMsg.id,
      task_id: userMsg.taskId,
      account_id: "grok-bot",
      agent_kind: "grok-bot",
      text: "帮我查一下 X 上今天的 AI 热榜",
    });

    // Push success records lastPushAt, clears lastPushError, and transitions message queued -> delivered
    const snapOk = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; lastPushAt?: number; lastPushError?: string }>;
    };
    const grokOk = snapOk.bots.find((b) => b.accountId === "grok-bot")!;
    expect(grokOk.lastPushAt).toBeGreaterThan(0);
    expect(grokOk.lastPushError).toBeUndefined();

    const deliveredDeadline = Date.now() + 2_000;
    let deliveredStatus = "";
    while (Date.now() < deliveredDeadline && deliveredStatus !== "delivered") {
      const checkMsgs = (await (await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, { headers: ownerHeaders })).json()) as {
        messages: Array<{ id: string; status: string }>;
      };
      deliveredStatus = checkMsgs.messages.find((m) => m.id === userMsg.id)?.status ?? "";
      if (deliveredStatus !== "delivered") await new Promise((r) => setTimeout(r, 20));
    }
    expect(deliveredStatus).toBe("delivered");

    // Grok replies immediately over MCP post_message(reply_to_task_id)
    const mcpReply = await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "post_message",
          arguments: { text: "今天 X 上最热的是开源模型与多智能体评测。", reply_to_task_id: userMsg.taskId },
        },
      }),
    });
    expect(mcpReply.status).toBe(200);
    const msgList = (await (await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ direction: string; status: string; text: string }>;
    };
    expect(msgList.messages.map((m) => [m.direction, m.status])).toEqual([
      ["user", "replied"],
      ["bot", "replied"],
    ]);

    // Webhook 401 surfaces lastPushError & marks message failed with statusDetail; fixing secret + retrying succeeds
    webhookMode = "unauthorized";
    const attemptsBeforeFail = attempts;
    const send2 = await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "第二次测试" }),
    });
    expect(send2.status).toBe(200);
    const { message: failedMsg } = (await send2.json()) as { message: { id: string } };
    const failDeadline = Date.now() + 3_000;
    let recordedErr: string | undefined;
    let failedRecord: { id: string; status: string; statusDetail?: string } | undefined;
    while (Date.now() < failDeadline && (!recordedErr || failedRecord?.status !== "failed")) {
      await new Promise((r) => setTimeout(r, 25));
      const snapFail = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
        bots: Array<{ accountId: string; lastPushError?: string }>;
      };
      recordedErr = snapFail.bots.find((b) => b.accountId === "grok-bot")?.lastPushError;
      const msgsFail = (await (await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, { headers: ownerHeaders })).json()) as {
        messages: Array<{ id: string; status: string; statusDetail?: string }>;
      };
      failedRecord = msgsFail.messages.find((m) => m.id === failedMsg.id);
    }
    expect(attempts).toBe(attemptsBeforeFail + 1);
    expect(recordedErr).toContain("HTTP 401");
    expect(failedRecord).toMatchObject({ id: failedMsg.id, status: "failed" });
    expect(failedRecord?.statusDetail).toContain("HTTP 401");

    const fixSecret = await fetch(`${base}/api/remote-agents/bots/grok-bot`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookSecret: `whsec_${randomBytes(32).toString("base64")}` }),
    });
    expect(fixSecret.status).toBe(200);
    expect(((await fixSecret.json()) as { lastPushError?: string }).lastPushError).toBeUndefined();

    // Retrying the failed message after webhook recovery reuses the message row and transitions to delivered
    webhookMode = "ok";
    const retryRes = await fetch(`${base}/api/remote-agents/bots/grok-bot/messages/${failedMsg.id}/retry`, {
      method: "POST",
      headers: ownerHeaders,
    });
    expect(retryRes.status).toBe(200);
    const retryDeadline = Date.now() + 3_000;
    let retriedStatus = "";
    while (Date.now() < retryDeadline && retriedStatus !== "delivered") {
      await new Promise((r) => setTimeout(r, 25));
      const msgsRetry = (await (await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, { headers: ownerHeaders })).json()) as {
        messages: Array<{ id: string; status: string; statusDetail?: string }>;
      };
      const found = msgsRetry.messages.find((m) => m.id === failedMsg.id);
      retriedStatus = found?.status ?? "";
    }
    expect(retriedStatus).toBe("delivered");

    // Grok Bot official Cursor/Automations Webhook (`Authorization: Bearer <key>`):
    // works both when pasting raw Key (`crsr_...`) and when pasting the full Header (`Authorization: Bearer crsr_...`)
    const bearerHits: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
    const expectedBearer = "crsr_grok_automation_token_123456";
    const bearerServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.headers["authorization"] !== `Bearer ${expectedBearer}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        bearerHits.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => bearerServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => bearerServer.close(() => resolve())));
    const bearerUrl = `http://127.0.0.1:${(bearerServer.address() as AddressInfo).port}/automations/webhook/test`;

    // Reject CR/LF header injection and empty Bearer/Authorization header
    for (const badSecret of ["Authorization: Bearer bad\r\nX-Injected: 1", "Authorization:", "Bearer   "]) {
      const badRes = await fetch(`${base}/api/remote-agents/bots/grok-bot`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ webhookUrl: bearerUrl, webhookSecret: badSecret }),
      });
      expect(badRes.status).toBe(400);
    }

    // 1) Raw Key (`密钥`)
    const saveRawKey = await fetch(`${base}/api/remote-agents/bots/grok-bot`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookUrl: bearerUrl, webhookSecret: expectedBearer }),
    });
    expect(saveRawKey.status).toBe(200);
    expect(await saveRawKey.text()).not.toContain(expectedBearer);
    expect((await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "Bearer raw key test" }),
    })).status).toBe(200);
    const bearerDeadline1 = Date.now() + 3_000;
    while (Date.now() < bearerDeadline1 && bearerHits.length < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(bearerHits).toHaveLength(1);
    expect(bearerHits[0]!.headers["authorization"]).toBe(`Bearer ${expectedBearer}`);
    expect(bearerHits[0]!.headers["webhook-signature"]).toBeUndefined();

    // 2) Full Header (`标头`: `Authorization: Bearer <key>`) — no duplicate Bearer prefix
    const saveHeader = await fetch(`${base}/api/remote-agents/bots/grok-bot`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ webhookUrl: bearerUrl, webhookSecret: `Authorization: Bearer ${expectedBearer}` }),
    });
    expect(saveHeader.status).toBe(200);
    expect(await saveHeader.text()).not.toContain(expectedBearer);
    expect((await fetch(`${base}/api/remote-agents/bots/grok-bot/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "Bearer header line test" }),
    })).status).toBe(200);
    const bearerDeadline2 = Date.now() + 3_000;
    while (Date.now() < bearerDeadline2 && bearerHits.length < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(bearerHits).toHaveLength(2);
    expect(bearerHits[1]!.headers["authorization"]).toBe(`Bearer ${expectedBearer}`);
    expect(bearerHits[1]!.headers["webhook-signature"]).toBeUndefined();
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

    // 4. Live-pushed messages (MCP Events & Webhook) auto-settled to delivered; poll-mode messages stay queued until ack_messages
    const settleDeadline = Date.now() + 2_000;
    let dotsMsgs: Array<{ id: string; status: string }> = [];
    while (Date.now() < settleDeadline) {
      const res = (await (await fetch(`${base}/api/remote-agents/bots/dots/messages`, { headers: ownerHeaders })).json()) as {
        messages: Array<{ id: string; status: string }>;
      };
      dotsMsgs = res.messages;
      if (dotsMsgs.find((m) => m.id === msg1.id)?.status === "delivered" && dotsMsgs.find((m) => m.id === msg2.id)?.status === "delivered") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dotsMsgs.find((m) => m.id === msg1.id)?.status).toBe("delivered");
    expect(dotsMsgs.find((m) => m.id === msg2.id)?.status).toBe("delivered");

    const toolsRes = await mcpCall("tools/list");
    const toolNames = ((toolsRes.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["ack_messages", "wait_for_message"]));

    // Send 2 poll-mode messages -> stay queued until explicitly acknowledged via ack_messages
    const pollMsg1 = ((await (await fetch(`${base}/api/remote-agents/bots/dots/messages`, {
      method: "POST", headers: ownerHeaders, body: JSON.stringify({ text: "轮询消息 1" }),
    })).json()) as { message: { id: string } }).message;
    const pollMsg2 = ((await (await fetch(`${base}/api/remote-agents/bots/dots/messages`, {
      method: "POST", headers: ownerHeaders, body: JSON.stringify({ text: "轮询消息 2" }),
    })).json()) as { message: { id: string } }).message;

    const ackRes = await mcpCall("tools/call", { name: "ack_messages", arguments: { message_ids: [pollMsg1.id, pollMsg2.id] } });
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

    const catalogAvatar = "icon:avatar-" + "a".repeat(40);
    const patchAvatar = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ avatarUrl: catalogAvatar }),
    });
    expect(patchAvatar.status).toBe(200);
    expect(await patchAvatar.json()).toMatchObject({ avatarUrl: catalogAvatar });

    // Unsafe or unknown avatar URLs are rejected
    for (const badAvatar of ["javascript:alert(1)", "http://example.com/a.png", "/api/uploads/att_nonexistent",
      catalogAvatar + "a", "icon:avatar-../file", "icon:avatar-"]) {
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

describe("Remote Agents & Personal Bots HTTP authorization boundaries", () => {
  const peers = ["phone", "ssh"] as const;
  const devices: HubAuthorityDevices = {
    enabled: true,
    localNodeId: "host",
    authenticateClient: (tok) => peers.find((id) => `${id}-client` === tok),
    isLocalPrincipal: (id) => id === "host",
    isActivePairedPrincipal: (id) => (peers as readonly string[]).includes(id),
    isMobilePrincipal: (id) => id === "phone",
    isSshPrincipal: (id) => id === "ssh",
  };

  function makeAuthReq(
    method: string,
    token?: string,
    headers: http.IncomingHttpHeaders = {},
    remoteAddress = "127.0.0.1",
  ): http.IncomingMessage {
    return {
      method,
      socket: { remoteAddress },
      headers: {
        host: "127.0.0.1:7788",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    } as http.IncomingMessage;
  }

  function resolveAuth(
    method: string,
    pathname: string,
    opts: { token?: string; isMobileConnector?: boolean; headers?: http.IncomingHttpHeaders; remoteAddress?: string } = {},
  ): { req: http.IncomingMessage; parsedUrl: URL; authority: HubRequestAuthority; requestOrigin: (r: http.IncomingMessage) => string } {
    const via = opts.isMobileConnector === true;
    const baseHeaders: http.IncomingHttpHeaders = via
      ? { "x-forwarded-proto": "https", "x-kulo-external-host": "hub.example:7790", ...opts.headers }
      : { ...opts.headers };
    const req = makeAuthReq(method, opts.token, baseHeaders, opts.remoteAddress);
    const requestOrigin = (r: http.IncomingMessage) => resolveHttpRequestOrigin(r, via);
    const parsedUrl = new URL(`${requestOrigin(req)}${pathname}`);
    const authority = resolveHubRequestAuthority({
      req,
      parsedUrl,
      hubAdminToken: HUB_TEST_ADMIN_TOKEN,
      devices,
      requestOrigin,
      isMobileConnector: via,
    });
    return { req, parsedUrl, authority, requestOrigin };
  }

  async function invokeRemoteAgentRoute(
    hub: Awaited<ReturnType<typeof startTestHub>>["hub"],
    method: string,
    pathname: string,
    opts: {
      body?: Record<string, unknown>;
      authority: HubRequestAuthority;
      req?: http.IncomingMessage;
      parsedUrl?: URL;
      requestOrigin?: (r: http.IncomingMessage) => string;
    },
  ): Promise<{ handled: boolean; status: number; payload: unknown }> {
    let status = 0;
    let payload: unknown;
    const req = opts.req ?? makeAuthReq(method);
    const requestOrigin = opts.requestOrigin ?? ((r) => resolveHttpRequestOrigin(r, false));
    const parsedUrl = opts.parsedUrl ?? new URL(`${requestOrigin(req)}${pathname}`);
    const handled = await handleRemoteAgentApiRoutes({
      hub,
      req,
      res: { setHeader: () => {} } as unknown as http.ServerResponse,
      parsedUrl,
      pathname,
      authority: opts.authority,
      readJsonObject: async () => opts.body ?? {},
      readJsonBody: async () => opts.body ?? {},
      sendJson: (_res, code, data) => {
        status = code;
        payload = data;
      },
      requestOrigin,
      currentDevice: () => opts.authority.principalId ?? "host",
      isHubSecret: () => false,
      openNativePermissionSettings: async () => {},
    } as HubHttpRouteContext);
    return { handled, status, payload };
  }

  it("permits paired mobile principal on /bots* and PUT /bridge/ingress while preserving same-origin and owner-only boundaries", async () => {
    const { hub, base } = await startTestHub();

    // Verify authentic paired mobile principal via MobileConnector (no Origin header, like Go hub_request.go)
    const mobileProbe = resolveAuth("GET", "/api/remote-agents/bots", {
      token: "phone-client",
      isMobileConnector: true,
    });
    expect(mobileProbe.authority).toMatchObject({
      principalId: "phone",
      isMobilePrincipal: true,
      isVerifiedMobileConnector: true,
      isTrustedMobilePeer: true,
      hasOwnerHubControl: false,
      isSshPrincipal: false,
    });
    expect(hasPersonalAccess(mobileProbe.authority)).toBe(true);

    const mobileCall = (method: string, pathname: string, body?: Record<string, unknown>, headers?: http.IncomingHttpHeaders) => {
      const resolved = resolveAuth(method, pathname, { token: "phone-client", isMobileConnector: true, headers });
      return invokeRemoteAgentRoute(hub, method, pathname, { ...resolved, body });
    };

    // 1. PUT /api/remote-agents/bridge/ingress succeeds for paired mobile principal
    const ingress = await mobileCall("PUT", "/api/remote-agents/bridge/ingress", {
      mode: "custom_https",
      publicBaseUrl: base,
    });
    expect(ingress.handled).toBe(true);
    expect(ingress.status).toBe(200);
    expect(ingress.payload).toMatchObject({ mode: "custom_https" });

    // 2. GET /api/remote-agents/bots succeeds
    const initialBots = await mobileCall("GET", "/api/remote-agents/bots");
    expect(initialBots.status).toBe(200);
    expect(initialBots.payload).toMatchObject({ bots: [] });

    // 3. POST /api/remote-agents/bots/connect succeeds
    const connected = await mobileCall("POST", "/api/remote-agents/bots/connect", {
      agentKind: "dots",
      transport: "remote_bridge",
      displayName: "Mobile Dots",
    });
    expect(connected.status).toBe(200);
    const { bot } = connected.payload as { bot: P.PersonalBridgeAccountView };
    expect(bot.accountId).toBe("dots");
    expect(bot.displayName).toBe("Mobile Dots");

    // 4. PATCH /api/remote-agents/bots/:accountId succeeds
    const patched = await mobileCall("PATCH", `/api/remote-agents/bots/${bot.accountId}`, {
      displayName: "Mobile Dots Renamed",
    });
    expect(patched.status).toBe(200);
    expect(patched.payload).toMatchObject({ accountId: "dots", displayName: "Mobile Dots Renamed" });

    // 5-7. Same-millisecond monotonic createdAt / readAt invariant:
    // POST /messages -> bot reply -> unreadCount === 1 -> POST /read -> unreadCount === 0 -> 2nd bot reply -> unreadCount === 1
    const fixedNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const sent = await mobileCall("POST", `/api/remote-agents/bots/${bot.accountId}/messages`, {
        text: "Hello from paired iPhone",
      });
      expect(sent.status).toBe(200);
      expect(sent.payload).toMatchObject({
        message: { accountId: "dots", direction: "user", text: "Hello from paired iPhone" },
      });

      const botReply1 = await hub.remoteAgents.chat.appendBotMessage(bot.accountId, "Mobile Dots Renamed", {
        text: "Reply from Dots",
      });
      expect(botReply1.createdAt).toBeGreaterThan(fixedNow);

      const listed = await mobileCall("GET", `/api/remote-agents/bots/${bot.accountId}/messages`);
      expect(listed.status).toBe(200);
      const listedBody = listed.payload as { bot: P.PersonalBridgeAccountView; messages: P.PersonalBotMessageRecord[] };
      expect(listedBody.messages).toHaveLength(2);
      expect(listedBody.messages[1]?.createdAt).toBe(botReply1.createdAt);
      expect(listedBody.bot.unreadCount).toBe(1);

      const readRes = await mobileCall("POST", `/api/remote-agents/bots/${bot.accountId}/read`, {});
      expect(readRes.status).toBe(200);
      expect(readRes.payload).toEqual({ ok: true, accountId: "dots" });
      const afterRead = await mobileCall("GET", `/api/remote-agents/bots/${bot.accountId}/messages`);
      expect((afterRead.payload as { bot: P.PersonalBridgeAccountView }).bot.unreadCount).toBe(0);

      // A subsequent bot reply in the exact same millisecond is STILL marked unread, and sending a user message clears it cleanly
      const botReply2 = await hub.remoteAgents.chat.appendBotMessage(bot.accountId, "Mobile Dots Renamed", {
        text: "Second reply same ms",
      });
      expect(botReply2.createdAt).toBeGreaterThan(botReply1.createdAt);
      const afterReply2 = await mobileCall("GET", `/api/remote-agents/bots/${bot.accountId}/messages`);
      expect((afterReply2.payload as { bot: P.PersonalBridgeAccountView }).bot.unreadCount).toBe(1);

      const sent2 = await mobileCall("POST", `/api/remote-agents/bots/${bot.accountId}/messages`, {
        text: "Follow-up same ms",
      });
      expect(sent2.status).toBe(200);
      expect((sent2.payload as { message: P.PersonalBotMessageRecord }).message.createdAt).toBeGreaterThanOrEqual(botReply2.createdAt);
      const afterSent2 = await mobileCall("GET", `/api/remote-agents/bots/${bot.accountId}/messages`);
      expect((afterSent2.payload as { bot: P.PersonalBridgeAccountView }).bot.unreadCount).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }

    // Cross-origin / cross-site mutations STILL rejected with 403 remote_agent_origin_required
    await expect(
      mobileCall("PUT", "/api/remote-agents/bridge/ingress", { mode: "none" }, { origin: "https://evil.example" }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_origin_required" });
    await expect(
      mobileCall("POST", `/api/remote-agents/bots/${bot.accountId}/messages`, { text: "csrf" }, { "sec-fetch-site": "cross-site" }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_origin_required" });

    // Owner-only routes MUST still reject paired mobile principal with 403 remote_agent_owner_required
    const ownerOnlyRequests: ReadonlyArray<readonly [string, string, Record<string, unknown>?]> = [
      ["POST", "/api/remote-agents/credentials", { ref: "remote-agent:mobile-denied", fields: { apiKey: "secret" } }],
      ["DELETE", "/api/remote-agents/credentials/remote-agent:mobile-denied"],
      ["POST", "/api/remote-agents/probe", { binding: { kind: "perplexity", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub" } }],
      ["POST", "/api/remote-agents/bridge/accounts", { accountId: "mobile-direct", agentKind: "dots" }],
      ["DELETE", `/api/remote-agents/bridge/accounts/${bot.accountId}`],
      ["GET", "/api/remote-agents/bridge"],
      ["GET", "/api/remote-agents/drivers"],
    ];
    for (const [method, pathname, body] of ownerOnlyRequests) {
      await expect(mobileCall(method, pathname, body), `${method} ${pathname} must stay owner-only`).rejects.toMatchObject({
        status: 403,
        code: "remote_agent_owner_required",
      });
    }

    // 8. DELETE /api/remote-agents/bots/:accountId succeeds
    const deleted = await mobileCall("DELETE", `/api/remote-agents/bots/${bot.accountId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.payload).toEqual({ ok: true, accountId: "dots" });
  });

  it("blocks mobile local_cdp / custom relayUrl / routeId, validates localCdpUrl, and isolates webhookSecret across origins", async () => {
    const { hub, base } = await startTestHub();

    const mobileCall = (method: string, pathname: string, body?: Record<string, unknown>, headers?: http.IncomingHttpHeaders) => {
      const resolved = resolveAuth(method, pathname, { token: "phone-client", isMobileConnector: true, headers });
      return invokeRemoteAgentRoute(hub, method, pathname, { ...resolved, body });
    };
    const ownerCall = (method: string, pathname: string, body?: Record<string, unknown>) => {
      const resolved = resolveAuth(method, pathname, {
        token: HUB_TEST_ADMIN_TOKEN,
        isMobileConnector: false,
        headers: { origin: "http://127.0.0.1:7788" },
      });
      return invokeRemoteAgentRoute(hub, method, pathname, { ...resolved, body });
    };

    // 1. Mobile MUST NOT bind local_cdp, localCdpUrl, or localBotId on POST /bots/connect or PATCH /bots/:accountId
    await expect(
      mobileCall("POST", "/api/remote-agents/bots/connect", { agentKind: "grok-bot", transport: "local_cdp" }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });
    await expect(
      mobileCall("POST", "/api/remote-agents/bots/connect", { agentKind: "grok-bot", localCdpUrl: "http://127.0.0.1:9222/" }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });
    await expect(
      mobileCall("POST", "/api/remote-agents/bots/connect", { agentKind: "grok-bot", localBotId: "local-1" }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });

    // Create a remote_bridge dots bot and grok-bot cleanly
    const dotsConn = await mobileCall("POST", "/api/remote-agents/bots/connect", {
      agentKind: "dots",
      transport: "remote_bridge",
    });
    expect(dotsConn.status).toBe(200);
    const grokConn = await ownerCall("POST", "/api/remote-agents/bots/connect", {
      agentKind: "grok-bot",
      transport: "local_cdp",
      localCdpUrl: "http://127.0.0.1:9222",
      localBotId: "grok-local-1",
    });
    expect(grokConn.status).toBe(200);
    expect((grokConn.payload as { bot: P.PersonalBridgeAccountView }).bot).toMatchObject({
      transport: "local_cdp",
      localCdpUrl: "http://127.0.0.1:9222/",
      localBotId: "grok-local-1",
    });

    for (const badPatch of [
      { transport: "local_cdp" },
      { localCdpUrl: "http://127.0.0.1:9222/" },
      { localBotId: "hijack" },
    ]) {
      await expect(
        mobileCall("PATCH", "/api/remote-agents/bots/dots", badPatch),
      ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });
    }

    // Even owner MUST be blocked from arbitrary/non-loopback localCdpUrl or switching non-grok bot to local_cdp
    for (const badUrl of [
      "http://169.254.169.254/",
      "https://127.0.0.1:9222/",
      "http://127.0.0.1:9222/json/list",
      "http://user:pass@127.0.0.1:9222/",
      "not-a-url",
    ]) {
      await expect(
        ownerCall("POST", "/api/remote-agents/bots/connect", {
          agentKind: "grok-bot",
          transport: "local_cdp",
          localCdpUrl: badUrl,
        }),
        `connect localCdpUrl=${badUrl} must be rejected`,
      ).rejects.toMatchObject({ status: 400, code: "invalid_agent_debug_endpoint" });
      await expect(
        ownerCall("PATCH", "/api/remote-agents/bots/grok-bot", { localCdpUrl: badUrl }),
        `patch localCdpUrl=${badUrl} must be rejected`,
      ).rejects.toMatchObject({ status: 400, code: "invalid_agent_debug_endpoint" });
    }
    await expect(
      ownerCall("PATCH", "/api/remote-agents/bots/dots", { transport: "local_cdp" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_remote_agent_request" });
    await expect(
      ownerCall("PATCH", "/api/remote-agents/bots/dots", { localCdpUrl: "http://127.0.0.1:9222/" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_agent_debug_endpoint" });

    // 2. Mobile MUST NOT set custom relayUrl or routeId on PUT /api/remote-agents/bridge/ingress
    await expect(
      mobileCall("PUT", "/api/remote-agents/bridge/ingress", {
        mode: "official_relay",
        relayUrl: "https://evil-relay.example",
      }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });
    await expect(
      mobileCall("PUT", "/api/remote-agents/bridge/ingress", {
        mode: "official_relay",
        officialRelayOptIn: true,
        routeId: "attacker-route-id",
      }),
    ).rejects.toMatchObject({ status: 403, code: "remote_agent_owner_required" });
    const mobileCustomHttps = await mobileCall("PUT", "/api/remote-agents/bridge/ingress", {
      mode: "custom_https",
      publicBaseUrl: base,
    });
    expect(mobileCustomHttps.status).toBe(200);

    // 3. Stored webhookSecret MUST NOT carry over when webhookUrl changes origin
    const startReceiver = async () => {
      const hits: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
      const srv = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          hits.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      onTestFinished(async () => { await new Promise<void>((resolve) => srv.close(() => resolve())); });
      return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, hits };
    };
    const rxA = await startReceiver();
    const rxB = await startReceiver();
    const waitHit = async (rx: { hits: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> }, path: string) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !rx.hits.some((h) => h.path === path)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return rx.hits.find((h) => h.path === path)!;
    };

    const secretA = "origin-a-webhook-secret";
    expect((await mobileCall("PATCH", "/api/remote-agents/bots/dots", {
      webhookUrl: `${rxA.url}/v1`,
      webhookSecret: secretA,
    })).status).toBe(200);

    // Same-origin path update retains existing secret
    expect((await mobileCall("PATCH", "/api/remote-agents/bots/dots", {
      webhookUrl: `${rxA.url}/v2`,
    })).status).toBe(200);
    await mobileCall("POST", "/api/remote-agents/bots/dots/messages", { text: "same-origin-check" });
    const hitA = await waitHit(rxA, "/v2");
    expect(hitA).toBeTruthy();
    const expectedSigA = `v1,${createHmac("sha256", Buffer.from(secretA, "utf8")).update(`${hitA.headers["webhook-id"]}.${hitA.headers["webhook-timestamp"]}.${hitA.body}`, "utf8").digest("base64")}`;
    expect(hitA.headers["webhook-signature"]).toBe(expectedSigA);

    // Cross-origin URL update WITHOUT new secret MUST drop previous origin's secret
    expect((await mobileCall("PATCH", "/api/remote-agents/bots/dots", {
      webhookUrl: `${rxB.url}/steal`,
    })).status).toBe(200);
    await mobileCall("POST", "/api/remote-agents/bots/dots/messages", { text: "cross-origin-no-secret" });
    const hitB1 = await waitHit(rxB, "/steal");
    expect(hitB1).toBeTruthy();
    expect(hitB1.headers["webhook-signature"]).toBeUndefined();

    // Cross-origin URL update WITH explicit new secret uses the new secret only
    const secretB = "origin-b-webhook-secret";
    expect((await mobileCall("PATCH", "/api/remote-agents/bots/dots", {
      webhookUrl: `${rxB.url}/signed`,
      webhookSecret: secretB,
    })).status).toBe(200);
    await mobileCall("POST", "/api/remote-agents/bots/dots/messages", { text: "cross-origin-new-secret" });
    const hitB2 = await waitHit(rxB, "/signed");
    expect(hitB2).toBeTruthy();
    const expectedSigB = `v1,${createHmac("sha256", Buffer.from(secretB, "utf8")).update(`${hitB2.headers["webhook-id"]}.${hitB2.headers["webhook-timestamp"]}.${hitB2.body}`, "utf8").digest("base64")}`;
    expect(hitB2.headers["webhook-signature"]).toBe(expectedSigB);
  });

  it("rejects SSH principals, unpaired peers, proxy-forwarded mobile requests, and untrusted callers with 403 on all personal bot and ingress routes", async () => {
    const { hub, base } = await startTestHub();

    const personalRoutes: ReadonlyArray<readonly [string, string, Record<string, unknown>?]> = [
      ["GET", "/api/remote-agents/bots"],
      ["POST", "/api/remote-agents/bots/connect", { agentKind: "dots", transport: "remote_bridge" }],
      ["PATCH", "/api/remote-agents/bots/dots", { displayName: "Blocked" }],
      ["DELETE", "/api/remote-agents/bots/dots"],
      ["GET", "/api/remote-agents/bots/dots/messages"],
      ["POST", "/api/remote-agents/bots/dots/messages", { text: "Blocked" }],
      ["POST", "/api/remote-agents/bots/dots/messages/pbm_demo/retry", {}],
      ["POST", "/api/remote-agents/bots/dots/read", {}],
      ["PUT", "/api/remote-agents/bridge/ingress", { mode: "custom_https", publicBaseUrl: base }],
    ];

    // 1. Authenticated SSH principal (direct and even defensive forged flags with isSshPrincipal: true)
    const sshDirect = resolveAuth("GET", "/api/remote-agents/bots", { token: "ssh-client", isMobileConnector: false });
    expect(sshDirect.authority.isSshPrincipal).toBe(true);
    expect(hasPersonalAccess(sshDirect.authority)).toBe(false);

    const forgedSshAuthority: HubRequestAuthority = {
      ...sshDirect.authority,
      hasOwnerHubControl: true,
      isTrustedMobilePeer: true,
      isSshPrincipal: true,
    };

    // 2. Untrusted caller: mobile token WITHOUT verified MobileConnector
    const unverifiedMobile = resolveAuth("GET", "/api/remote-agents/bots", {
      token: "phone-client",
      isMobileConnector: false,
      remoteAddress: "192.168.1.55",
    });
    expect(unverifiedMobile.authority).toMatchObject({
      principalId: "phone",
      isMobilePrincipal: true,
      isVerifiedMobileConnector: false,
      isTrustedMobilePeer: false,
      hasOwnerHubControl: false,
    });

    // 3. Unpaired / revoked mobile principal (isActivePairedPrincipal === false)
    const unpairedReq = makeAuthReq("GET", "phone-client", {
      "x-forwarded-proto": "https",
      "x-kulo-external-host": "hub.example:7790",
    });
    const unpairedAuth = resolveHubRequestAuthority({
      req: unpairedReq,
      parsedUrl: new URL("https://hub.example:7790/api/remote-agents/bots"),
      hubAdminToken: HUB_TEST_ADMIN_TOKEN,
      devices: { ...devices, isActivePairedPrincipal: () => false },
      requestOrigin: (r) => resolveHttpRequestOrigin(r, true),
      isMobileConnector: true,
    });
    expect(unpairedAuth).toMatchObject({
      principalId: "phone",
      isMobilePrincipal: true,
      isVerifiedMobileConnector: true,
      isTrustedMobilePeer: false,
      hasOwnerHubControl: false,
    });
    expect(hasPersonalAccess(unpairedAuth)).toBe(false);

    // 4. MobileConnector request carrying untrusted proxy forwarding headers (x-forwarded-for / x-forwarded-host)
    const proxyHeaderMobile = resolveAuth("GET", "/api/remote-agents/bots", {
      token: "phone-client",
      isMobileConnector: true,
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(proxyHeaderMobile.authority).toMatchObject({
      principalId: "phone",
      isVerifiedMobileConnector: false,
      isTrustedMobilePeer: false,
      hasOwnerHubControl: false,
    });
    expect(hasPersonalAccess(proxyHeaderMobile.authority)).toBe(false);

    // 5. Untrusted caller: unauthenticated anonymous caller
    const anonymous = resolveAuth("GET", "/api/remote-agents/bots", { isMobileConnector: false });
    expect(anonymous.authority.principalId).toBeUndefined();
    expect(hasPersonalAccess(anonymous.authority)).toBe(false);

    for (const [label, authority] of [
      ["ssh-direct", sshDirect.authority],
      ["ssh-forged-flags", forgedSshAuthority],
      ["unverified-mobile", unverifiedMobile.authority],
      ["unpaired-mobile", unpairedAuth],
      ["proxy-forwarded-mobile", proxyHeaderMobile.authority],
      ["anonymous", anonymous.authority],
    ] as const) {
      for (const [method, pathname, body] of personalRoutes) {
        await expect(
          invokeRemoteAgentRoute(hub, method, pathname, { authority, body }),
          `${label} must receive 403 on ${method} ${pathname}`,
        ).rejects.toMatchObject({
          status: 403,
          code: "remote_agent_owner_required",
        });
      }
    }
  });

  it("auto-converges superseded queued user messages on reply and reconciles stuck historical records", async () => {
    const { base, ownerHeaders, hub } = await startTestHub();
    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "grok-bot", displayName: "GrokBot" }),
    });
    const { bot, guide } = (await connectRes.json()) as {
      bot: { accountId: string; mcpUrl: string };
      guide: { bearerToken?: string };
    };

    const sendText = async (text: string) => {
      const r = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, {
        method: "POST", headers: ownerHeaders, body: JSON.stringify({ text }),
      });
      return ((await r.json()) as { message: { id: string; taskId: string } }).message;
    };
    const m1 = await sendText("哈喽哈喽");
    const m2 = await sendText("哈喽哈喽");
    const m3 = await sendText("哈喽哈喽");

    // Bot replies only to m3 -> m3 becomes replied AND earlier m1/m2 auto-converge to delivered
    const replyRes = await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "post_message", arguments: { text: "哈喽！我在。", reply_to_task_id: m3.taskId } },
      }),
    });
    expect(replyRes.status).toBe(200);

    const list1 = (await (await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ id: string; direction: string; status: string }>;
    };
    expect(list1.messages.find((m) => m.id === m1.id)?.status).toBe("delivered");
    expect(list1.messages.find((m) => m.id === m2.id)?.status).toBe("delivered");
    expect(list1.messages.find((m) => m.id === m3.id)?.status).toBe("replied");

    // Bot replies WITHOUT reply_to_task_id -> converges pending user message too
    const m4 = await sendText("帮我看下日程");
    await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "post_message", arguments: { text: "好的，今天下午 2 点开会。" } },
      }),
    });
    const list2 = (await (await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ id: string; status: string }>;
    };
    expect(list2.messages.find((m) => m.id === m4.id)?.status).toBe("delivered");

    // Proactive titled briefing does NOT prematurely swallow a fresh (<15m) poll-mode user message
    const m5 = await sendText("顺便帮我查一下航班");
    await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "post_message", arguments: { title: "今日晨报", text: "今天天气晴。" } },
      }),
    });
    const list3 = (await (await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ id: string; status: string }>;
    };
    expect(list3.messages.find((m) => m.id === m5.id)?.status).toBe("queued");

    // Simulate legacy stuck durable state (macmini upgrade scenario): force m1/m2 back to queued before existing bot replies
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const { PersonalBotChatDoc } = await import("../packages/hub/src/remote-agents/personal-bridge-chat.js");
    await hub.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      d.messages[bot.accountId] = (d.messages[bot.accountId] ?? []).map((m) =>
        m.id === m1.id || m.id === m2.id ? { ...m, status: "queued" as const } : m,
      );
    }, BACKGROUND_CONTEXT);
    const listAfterReconcile = (await (await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ id: string; status: string }>;
    };
    expect(listAfterReconcile.messages.find((m) => m.id === m1.id)?.status).toBe("delivered");
    expect(listAfterReconcile.messages.find((m) => m.id === m2.id)?.status).toBe("delivered");
    expect(listAfterReconcile.messages.find((m) => m.id === m5.id)?.status).toBe("queued");
  });
});
