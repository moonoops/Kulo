import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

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

    // 6. Bot calls sync_bot_profile & post_message via OAuth Bearer token
    const mcpCall = async (method: string, params?: Record<string, unknown>, bearer = tok.access_token) => {
      const r = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { result?: { structuredContent?: Record<string, unknown>; tools?: Array<{ name: string }> } };
    };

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
});
