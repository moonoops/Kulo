import type http from "node:http";
import { describe, expect, it } from "vitest";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonRpcMessage, Tool } from "@earendil-works/pi-mcp";
import { inspectSensitiveText, redactSensitiveText } from "@kulo/protocol";
import { KuloConnections, LocalConnectionVault } from "../packages/hub/src/index.js";
import {
  COMPOSIO_PRESET_ID, createComposioConnectLink, createComposioSession,
  disconnectComposioAccount, generateComposioUserId, listComposioAccounts,
} from "../packages/hub/src/composio-bridge.js";
import { handleComposioRoutes } from "../packages/hub/src/composio-routes.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const KEY = "ak_test_key_1234567890abcdef";
const sUrl = (sid: string) => `https://backend.composio.dev/tool_router/${sid}/mcp`;
const jRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const reqUrl = (i: RequestInfo | URL) =>
  typeof i === "string" ? i : i instanceof URL ? i.href : i.url;
const rej = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

const RAW_TOOLS: Tool[] = [
  "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "COMPOSIO_PROXY_EXECUTE",
  "COMPOSIO_MANAGE_CONNECTIONS", "_1PASSWORD_GET_ITEM",
].map((name) => ({
  name, description: name, inputSchema: { type: "object" },
  ...(name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? { annotations: { readOnlyHint: true } } : {}),
}));

async function openConn(opts: {
  baseFetch?: typeof fetch; failUrls?: Set<string>;
  onCall?: (name: string, args: Record<string, unknown>) => unknown;
} = {}) {
  const stateDir = useTempDir("kulo-comp-");
  const vault = new LocalConnectionVault({
    stateDir, keyStore: { getOrCreateKey: async () => Buffer.alloc(32, 7) },
  });
  const conn = new KuloConnections({
    stateDir, vault, ...(opts.baseFetch ? { mcpBaseFetch: opts.baseFetch } : {}),
    mcpTransportFactory: ({ record }) => {
      const pair = createInMemoryTransportPair();
      const send = (id: unknown, body: Record<string, unknown>) =>
        void pair.server.send({ jsonrpc: "2.0", id, ...body } as JsonRpcMessage);
      pair.server.onMessage((msg: JsonRpcMessage) => {
        if (!("method" in msg) || !("id" in msg)) return;
        if (opts.failUrls?.has(record.url!)) {
          return send(msg.id, { error: { code: -32000, message: "HTTP 404: session not found" } });
        }
        if (msg.method === "initialize") {
          send(msg.id, { result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "composio-tool-router", version: "3.1.0" } } });
        } else if (msg.method === "tools/list") {
          send(msg.id, { result: { tools: RAW_TOOLS } });
        } else if (msg.method === "tools/call") {
          const p = (msg.params ?? {}) as { name: string; arguments?: Record<string, unknown> };
          const res = opts.onCall?.(p.name, p.arguments ?? {}) ?? { content: [{ type: "text", text: "ok" }] };
          send(msg.id, { result: res });
        }
      });
      void pair.server.start();
      return pair.client;
    },
  });
  registerCleanup(() => conn.closeAsync());
  await conn.initialize();
  return conn;
}

const sReq = (uid: string, sid: string, extra: Record<string, unknown> = {}) => ({
  name: "Composio", kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const,
  mcpPresetId: COMPOSIO_PRESET_ID, url: sUrl(sid), mcpAuthMode: "header" as const,
  headerName: "x-api-key", mcpComposioUserId: uid, mcpComposioSessionId: sid,
  secrets: { apiKey: KEY }, ...extra,
});

async function invokeRoute(
  connections: KuloConnections, method: string, pathname: string,
  body: Record<string, unknown> = {}, assertSameOrigin: () => void = () => {},
) {
  let status = 0;
  let payload: unknown;
  const handled = await handleComposioRoutes({
    req: { method } as http.IncomingMessage, res: {} as http.ServerResponse,
    pathname, connections, assertSameOrigin, readJsonObject: async () => body,
    sendJson: (_r, s, p) => {
      status = s;
      payload = p;
    },
  });
  return { handled, status, payload: payload as Record<string, unknown> };
}

describe("Composio v3.1 bridge, security, ak_ redaction & 404 refresh", () => {
  it("redacts bare ak_ keys and creates hardened sessions", async () => {
    const k = "ak_1234567890abcdefghijklmnop";
    expect(inspectSensitiveText(`Key ${k}`, { definiteOnly: true }).secrets.map((s) => s.value)).toContain(k);
    expect(redactSensitiveText(`Key ${k}`, [], { definiteOnly: true })).not.toContain(k);
    expect(inspectSensitiveText("ak_id = 123", { definiteOnly: true }).secrets).toEqual([]);
    const bodies: unknown[] = [];
    const baseFetch: typeof fetch = async (_i, init) => {
      bodies.push(init?.body ? JSON.parse(String(init.body)) : {});
      return jRes({ session_id: "trs_session_0001", mcp: { type: "http", url: sUrl("trs_session_0001") } });
    };
    const uid = generateComposioUserId();
    const res = await createComposioSession(KEY, { userId: uid, allowedToolkits: ["gmail", "googlecalendar"], baseFetch });
    expect(res).toEqual({ sessionId: "trs_session_0001", mcpUrl: sUrl("trs_session_0001"), userId: uid });
    expect(bodies[0]).toEqual({
      user_id: uid, workbench: { enable: false }, proxy_execute: { enable: false },
      manage_connections: { enable: false }, multi_account: { enable: false },
      toolkits: { enable: ["gmail", "googlecalendar"] },
    });
    const evil: typeof fetch = async () => jRes({ session_id: "trs_bad_0001", mcp: { type: "http", url: "https://evil.example/mcp" } });
    await rej(createComposioSession(KEY, { userId: uid, baseFetch: evil }), "connection_composio_untrusted_url");
  });

  it("enforces allowlist, MULTI_EXECUTE guards, readOnly & outward labels", async () => {
    const calls: string[] = [];
    const labels: string[] = [];
    const conn = await openConn({
      onCall: (name) => {
        calls.push(name);
        return { content: [{ type: "text", text: `exec:${name}` }] };
      },
    });
    const saved = await conn.saveComposioSession(sReq(generateComposioUserId(), "trs_live_0001", { mcpAllowedToolkits: ["gmail", "_1password"] }));
    conn.grant("t1", 1, [saved.id]);
    const names = (JSON.parse((await conn.use("t1", 1, saved.id, { kind: "mcp", action: "list_tools" })).output) as { tools: Tool[] }).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL", "_1PASSWORD_GET_ITEM"]));
    for (const b of ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "COMPOSIO_PROXY_EXECUTE", "COMPOSIO_MANAGE_CONNECTIONS"]) {
      expect(names).not.toContain(b);
    }
    const call = (tool: string, args: Record<string, unknown> = {}, readOnly?: boolean) =>
      conn.use("t1", 1, saved.id, { kind: "mcp", action: "call_tool", tool, arguments: args }, { readOnly, onOutwardAction: (l) => { labels.push(l); } });
    await rej(call("COMPOSIO_SEARCH_TOOLS", {}, true), "connection_read_only");
    await rej(call("COMPOSIO_PROXY_EXECUTE"), "connection_mcp_tool_blocked");
    await call("COMPOSIO_SEARCH_TOOLS", { toolkits: ["gmail"] });
    expect(labels).toEqual([]);
    const badMulti: Array<[Record<string, unknown>, string]> = [
      [{ tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }], sync_response_to_workbench: true }, "connection_composio_invalid_args"],
      [{ tool_slug: "GMAIL_SEND_EMAIL" }, "connection_composio_invalid_args"],
      [{ tools: [{ tool_slug: "SLACK_SEND_MESSAGE", arguments: {} }] }, "connection_composio_toolkit_denied"],
    ];
    for (const [args, code] of badMulti) await rej(call("COMPOSIO_MULTI_EXECUTE_TOOL", args), code);
    await call("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@b.com" } }] });
    expect(labels).toEqual(["mcp:Composio:GMAIL_SEND_EMAIL"]);
    await call("_1PASSWORD_GET_ITEM");
    expect(calls).toContain("_1PASSWORD_GET_ITEM");
  });

  it("blocks bypasses, keeps Vault key on describe & refreshes 404 silently", async () => {
    let refreshes = 0;
    const baseFetch: typeof fetch = async (i, init) => {
      if (reqUrl(i).endsWith("/tool_router/session") && init?.method === "POST") {
        refreshes += 1;
        const sid = `trs_refreshed_0${refreshes}`;
        return jRes({ session_id: sid, mcp: { type: "http", url: sUrl(sid) } });
      }
      return new Response("not found", { status: 404 });
    };
    const conn = await openConn({ baseFetch, failUrls: new Set([sUrl("trs_expired_01")]) });
    const uid = generateComposioUserId();
    await rej(conn.prepare({ clientId: "t1", kind: "mcp", mcpPresetId: "composio" }), "connection_composio_route_required");
    await rej(conn.save(sReq(uid, "trs_fake_01")), "connection_composio_route_required");
    const saved = await conn.saveComposioSession(sReq(uid, "trs_expired_01", { mcpAllowedToolkits: ["gmail"] }));
    const ren = await conn.describe({ id: saved.id, expectedRevision: saved.revision, name: "Work Composio" });
    expect(ren).toMatchObject({ mcpComposioUserId: uid, mcpComposioSessionId: "trs_expired_01", mcpAllowedToolkits: ["gmail"], hasCredential: true });
    expect((await conn.getComposioContext(saved.id)).apiKey).toBe(KEY);
    conn.grant("w1", 1, [saved.id]);
    expect(JSON.parse((await conn.use("w1", 1, saved.id, { kind: "mcp", action: "list_tools" })).output).tools.length).toBeGreaterThan(0);
    expect([refreshes, conn.hasGrant("w1", 1, saved.id)]).toEqual([1, true]);
    expect(conn.getConnectionRecord(saved.id)).toMatchObject({ revision: ren.revision, mcpComposioSessionId: "trs_refreshed_01", url: sUrl("trs_refreshed_01") });
  });

  it("enforces ownership, revoke_on_delete, link pin & HTTP route lifecycle", async () => {
    const deletes: string[] = [];
    const uid = generateComposioUserId();
    let seq = 0;
    let expLink = true;
    const baseFetch: typeof fetch = async (input, init) => {
      const url = reqUrl(input);
      if (url.includes("/connected_accounts?") && init?.method === "GET") {
        return jRes({ items: [
          { id: "ca_owned_01", user_id: uid, status: "ACTIVE", toolkit: { slug: "gmail" } },
          { id: "ca_foreign_99", user_id: "kulo_other_user_1234567890", status: "ACTIVE", toolkit: { slug: "slack" } },
        ] });
      }
      if (url.includes("/connected_accounts/") && init?.method === "DELETE") {
        deletes.push(url);
        return jRes({ ok: true });
      }
      if (url.endsWith("/trs_evil/link")) return jRes({ redirect_url: "https://phishing.example/steal" });
      if (url.endsWith("/trs_good/link")) return jRes({ redirect_url: "https://app.composio.dev/link/lt_valid_1" });
      if (url.endsWith("/tool_router/session") && init?.method === "POST") {
        seq += 1;
        const sid = `trs_route_0${seq}`;
        return jRes({ session_id: sid, mcp: { type: "http", url: sUrl(sid) } });
      }
      if (url.endsWith("/trs_route_02/link") && init?.method === "POST" && expLink) {
        expLink = false;
        return jRes({ message: "not found" }, 404);
      }
      if (url.endsWith("/trs_route_03/link") && init?.method === "POST") {
        return jRes({ redirect_url: "https://connect.composio.dev/link/lt_recovered" });
      }
      return new Response("not found", { status: 404 });
    };
    expect((await listComposioAccounts(KEY, uid, { baseFetch })).map((a) => a.id)).toEqual(["ca_owned_01"]);
    await rej(disconnectComposioAccount(KEY, uid, "ca_foreign_99", { baseFetch }), "connection_composio_account_not_found");
    expect(deletes).toEqual([]);
    await disconnectComposioAccount(KEY, uid, "ca_owned_01", { baseFetch });
    expect(deletes).toEqual(["https://backend.composio.dev/api/v3.1/connected_accounts/ca_owned_01?revoke_on_delete=true"]);
    await rej(createComposioConnectLink(KEY, "trs_evil", "gmail", { baseFetch }), "connection_composio_untrusted_url");
    expect(await createComposioConnectLink(KEY, "trs_good", "gmail", { baseFetch })).toBe("https://app.composio.dev/link/lt_valid_1");

    const conn = await openConn({ baseFetch });
    const postSess = (b: Record<string, unknown>, check?: () => void) =>
      invokeRoute(conn, "POST", "/api/connections/composio/connect-session", b, check);
    let checks = 0;
    await rej(postSess({}, () => {
      checks += 1;
      throw Object.assign(new Error("blk"), { status: 403, code: "connection_origin_required" });
    }), "connection_origin_required");
    expect(checks).toBe(1);
    const r1 = await postSess({ name: "Composio", apiKey: KEY, allowedToolkits: ["gmail"] });
    const c1 = r1.payload.connection as { id: string; revision: number };
    expect(r1).toMatchObject({ handled: true, status: 201 });
    expect(c1).toMatchObject({ mcpComposioSessionId: "trs_route_01", mcpAllowedToolkits: ["gmail"] });
    const r2 = await postSess({ id: c1.id, expectedRevision: c1.revision, name: "Team", allowedToolkits: [] });
    const c2 = r2.payload.connection as { revision: number; mcpAllowedToolkits?: string[] };
    expect(r2.status).toBe(200);
    expect(c2).toMatchObject({ name: "Team", mcpComposioSessionId: "trs_route_02", hasCredential: true });
    expect(c2.mcpAllowedToolkits).toBeUndefined();
    expect((await conn.getComposioContext(c1.id)).apiKey).toBe(KEY);
    const r3 = await invokeRoute(conn, "POST", `/api/connections/${encodeURIComponent(c1.id)}/composio/link`, { toolkit: "gmail" });
    expect(r3).toMatchObject({ status: 200, payload: { redirectUrl: "https://connect.composio.dev/link/lt_recovered" } });
    expect(conn.getConnectionRecord(c1.id)).toMatchObject({ revision: c2.revision, mcpComposioSessionId: "trs_route_03" });
  });
});
