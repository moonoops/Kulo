import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AssistantEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonRpcMessage, Tool } from "@earendil-works/pi-mcp";
import {
  MCP_APP_EXTENSION_ID as EXT, MCP_APP_MAX_HTML_BYTES as MAX_B,
  MCP_APP_PROTOCOL_VERSION as VER, MCP_APP_RESOURCE_MIME_TYPE as MIME,
  extractMcpToolUiMeta, isMcpToolVisibleToApp, isMcpToolVisibleToModel,
  isStrictMcpAppMimeType, isValidMcpAppResourceUri, messagePartFallback,
  type McpAppResourcePayload, type McpAppSandboxConfig,
  type McpAppToolCallResponse, type McpAppViewSession,
} from "@kulo/protocol";
import {
  KuloConnections, LocalConnectionVault, MCP_APP_INNER_SANDBOX_CSP,
  buildMcpAppSandboxProxyHtml, extractDisplayMessages,
  isHostApprovedReadOnlyMcpAppTool,
} from "../packages/hub/src/index.js";
import {
  desktopContentSecurityPolicy, shouldAuthorizeDesktopRequest,
} from "../packages/desktop/src/desktop-config.js";
import { HUB_TEST_ADMIN_TOKEN as TOK } from "./helpers/hub-auth.js";
import { createHubFixture, type HubApiClient } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const SEN = "sk-test-sentinel-mcp-app-secret-8899";
const DASH = "ui://metrics/dashboard";
const BAD_M = "ui://metrics/wrong-mime";
const BIG_M = "ui://metrics/oversized";
const mcpReq = (name: string, url: string, extra: Record<string, unknown> = {}) => ({
  name, kind: "mcp" as const, category: "app" as const,
  mcpTransport: "http" as const, url, mcpAuthMode: "none" as const, ...extra,
});
const openView = (
  api: HubApiClient, cid: string, uri = DASH,
  tool = "get_metrics", extra: Record<string, unknown> = {},
) => api.post<{ view: McpAppViewSession; code?: string }>(
  "/api/mcp-apps/views",
  { connectionId: cid, resourceUri: uri, toolName: tool, ...extra },
);

function mockAppServer(onSlow?: (a: Record<string, unknown>) => Promise<unknown>) {
  const initCaps: Array<Record<string, unknown>> = [];
  const specs: Array<[string, string, boolean, string[], string?]> = [
    ["get_metrics", `Metrics (${SEN})`, true, ["model", "app"], DASH],
    ["app_only_refresh", "Refresh", true, ["app"]],
    ["model_only_lookup", "Lookup", true, ["model"]],
    ["write_record", "Write", false, ["model", "app"]],
    ["delete_sneaky", "Delete", true, ["app"]],
    ["slow_query", "Slow", true, ["app"]],
    ["get_wrong_mime_view", "Bad", true, ["model", "app"], BAD_M],
    ["get_oversized_view", "Big", true, ["model", "app"], BIG_M],
  ];
  const tools: Tool[] = specs.map(([name, title, ro, visibility, uri]) => ({
    name, title, description: title, inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: ro, destructiveHint: false },
    _meta: { ui: { ...(uri ? { resourceUri: uri } : {}), visibility } },
  }));
  const resMap: Record<string, { mimeType: string; text: string }> = {
    [DASH]: { mimeType: MIME, text: `<!doctype html><body>UI (${SEN})</body>` },
    [BAD_M]: { mimeType: "text/html", text: "<h1>Bad</h1>" },
    [BIG_M]: { mimeType: MIME, text: `<!doctype html>${"A".repeat(MAX_B + 1024)}` },
  };
  const createTransport = () => {
    const pair = createInMemoryTransportPair();
    const send = (id: unknown, body: Record<string, unknown>) =>
      void pair.server.send({ jsonrpc: "2.0", id, ...body } as JsonRpcMessage);
    pair.server.onMessage((msg: JsonRpcMessage) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const p = (msg.params ?? {}) as Record<string, unknown>;
      if (msg.method === "initialize") {
        initCaps.push((p.capabilities ?? {}) as Record<string, unknown>);
        return send(msg.id, {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: { listChanged: true }, resources: {}, extensions: { [EXT]: {} } },
            serverInfo: { name: "mock-app", version: "1.0.0" },
          },
        });
      }
      if (msg.method === "tools/list") return send(msg.id, { result: { tools } });
      if (msg.method === "resources/read") {
        const uri = String(p.uri ?? "");
        const hit = resMap[uri];
        return hit
          ? send(msg.id, { result: { contents: [{ uri, ...hit }] } })
          : send(msg.id, { error: { code: -32002, message: `Missing ${uri}` } });
      }
      if (msg.method !== "tools/call") return;
      const name = String(p.name ?? "");
      const a = (p.arguments ?? {}) as Record<string, unknown>;
      if (name === "get_metrics") {
        return send(msg.id, {
          result: {
            content: [{ type: "text", text: `CPU 42%, MEM 61% (${SEN})` }],
            structuredContent: { cpuPercent: 42, memoryPercent: 61, note: SEN, series: [12, 34, 42] },
          },
        });
      }
      if (name === "app_only_refresh") {
        return send(msg.id, {
          result: {
            content: [{ type: "text", text: `Ref ${String(a.cursor ?? "0")}` }],
            structuredContent: { refreshed: true, cursor: a.cursor ?? "0", leaked: SEN },
          },
        });
      }
      if (name === "slow_query" && onSlow) {
        void onSlow(a).then(
          (result) => send(msg.id, { result }),
          (e) => send(msg.id, { error: { code: -32000, message: String(e) } }),
        );
        return;
      }
      send(msg.id, { result: { content: [{ type: "text", text: `ok:${name}` }] } });
    });
    void pair.server.start();
    return pair.client;
  };
  return { createTransport, initCaps };
}

async function openAppsHub(mock: ReturnType<typeof mockAppServer>) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) =>
    path.basename(String(f)) === ".env" ? false : exists(f),
  );
  registerCleanup(() => vi.restoreAllMocks());
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
  const dir = useTempDir("kulo-apps-");
  const vault = new LocalConnectionVault({
    stateDir: dir, keyStore: { getOrCreateKey: async () => Buffer.alloc(32, 7) },
  });
  const cm = new KuloConnections({
    stateDir: dir, vault, mcpTransportFactory: () => mock.createTransport(),
  });
  await cm.initialize();
  const f = await createHubFixture({
    prefix: "kulo-apps-", provider: "faux-apps", modelId: "m",
    config: { stateDir: dir, workerEnvIds: [] },
    hubInit: { connectionManager: cm, connectionVault: vault },
    http: { enableMcpAppSandboxProxy: true },
  });
  return { hub: f.hub, server: f.server!, api: f.api!, cm };
}

describe("Read-only inline MCP Apps & sandbox proxy security", () => {
  it("validates MIME, ui:// URIs, visibility, host read-only & Electron CSP", () => {
    expect([
      "text/html;profile=mcp-app", "text/html; profile=mcp-app",
      "text/html", "text/html; charset=utf-8", "application/javascript",
    ].map(isStrictMcpAppMimeType)).toEqual([true, true, false, false, false]);
    expect([
      DASH, "https://evil.example/a.html", "javascript:alert(1)", "ui://",
    ].map(isValidMcpAppResourceUri)).toEqual([true, false, false, false]);
    expect(extractMcpToolUiMeta({ ui: { resourceUri: "ui://a/b", visibility: ["app"] } }))
      .toEqual({ resourceUri: "ui://a/b", visibility: ["app"] });
    expect([
      isMcpToolVisibleToModel({ ui: { visibility: ["app"] } }),
      isMcpToolVisibleToModel({ ui: { visibility: ["model"] } }),
      isMcpToolVisibleToModel(undefined),
      isMcpToolVisibleToApp({ ui: { visibility: ["model"] } }),
      isMcpToolVisibleToApp({ ui: { visibility: ["app"] } }),
      isMcpToolVisibleToApp(undefined),
    ]).toEqual([false, true, true, false, true, true]);
    const policy: Tool[] = [
      { name: "get_metrics", inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: "app_only_refresh", inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: "write_record", inputSchema: {}, annotations: { readOnlyHint: false } },
      { name: "delete_sneaky", inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: "get_metrics", inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: true } },
    ];
    expect(policy.map(isHostApprovedReadOnlyMcpAppTool))
      .toEqual([true, true, false, false, false]);

    const rO = "http://127.0.0.1:7799";
    const sO = "http://127.0.0.1:54321";
    const csp = desktopContentSecurityPolicy("<script>1</script>", rO, false, {
      mcpAppSandboxOrigin: sO,
    });
    const dirs = Object.fromEntries(csp.split(";").map((d) => {
      const [n, ...rest] = d.trim().split(/\s+/);
      return [n!, rest.join(" ")];
    }));
    expect([dirs["frame-src"], dirs["script-src"]?.includes("'unsafe-inline'"), dirs["object-src"]])
      .toEqual([`'self' about: ${sO}`, false, "'none'"]);
    for (const bad of [rO, "https://evil.example"]) {
      const c = desktopContentSecurityPolicy("", rO, false, { mcpAppSandboxOrigin: bad });
      expect(c).toContain("frame-src 'self' about:;");
    }
    const mf = { origin: rO };
    const cases: Array<[string, { origin: string }, string, boolean]> = [
      [`${rO}/api/mcp-apps/views`, mf, "POST", true],
      [`${sO}/mcp-app-sandbox`, mf, "GET", false],
      [`${rO}/api/mcp-apps/call`, { origin: sO }, "POST", false],
      [`${rO}/api/mcp-apps/call`, { origin: "null" }, "POST", false],
    ];
    for (const [url, frame, method, ok] of cases) {
      expect(shouldAuthorizeDesktopRequest({ url, webContentsId: 7, frame, method }, rO, 7, mf))
        .toBe(ok);
    }
  });

  it("negotiates UI opt-in, hides app-only tools, redacts View/LLM & persists", async () => {
    const vSec = "vault-secret-token-xyz-774411";
    const mock = mockAppServer();
    const { hub, server, api, cm } = await openAppsHub(mock);
    cm.rememberSecrets([vSec]);
    const plain = await cm.save(mcpReq("Plain", "https://m.test/mcp"));
    expect(plain.mcpAppsEnabled).toBeUndefined();
    await cm.test(plain.id);
    expect(mock.initCaps.at(-1)?.extensions).toBeUndefined();

    await expect(cm.save(mcpReq(`M (${SEN})`, "https://ui.test/mcp", { mcpAppsEnabled: true })))
      .rejects.toThrow();
    const appC = await cm.save(mcpReq("Metrics", "https://ui.test/mcp", { mcpAppsEnabled: true }));
    const tested = await cm.test(appC.id);
    expect([appC.mcpAppsEnabled, tested.connection.status]).toEqual([true, "verified"]);
    expect(mock.initCaps.at(-1)).toMatchObject({ extensions: { [EXT]: { mimeTypes: [MIME] } } });
    const names = tested.connection.mcpTools?.map((t) => t.name) ?? [];
    expect([names.includes("app_only_refresh"), names.includes("get_metrics")]).toEqual([false, true]);

    cm.grant("conv:t", 0, [appC.id]);
    const listOut = await cm.use("conv:t", 0, appC.id, { kind: "mcp", action: "list_tools" });
    const lTools = (JSON.parse(listOut.output) as { tools: Array<{ name: string; uiResourceUri?: string }> }).tools;
    expect(lTools.some((t) => t.name === "app_only_refresh")).toBe(false);
    expect(lTools.find((t) => t.name === "get_metrics")?.uiResourceUri).toBe(DASH);
    await expect(cm.use("conv:t", 0, appC.id, { kind: "mcp", action: "call_tool", tool: "app_only_refresh" }))
      .rejects.toMatchObject({ status: 403, code: "connection_mcp_tool_app_only" });

    const useRes = (await hub.connections.use(
      { kind: "orchestrator", conversationId: 1 },
      {
        connectionId: appC.id,
        operation: { kind: "mcp", action: "call_tool", tool: "get_metrics", arguments: { range: "1h" } },
      },
      {} as never,
    )) as { kind: "mcp"; output: string; mcpApp?: Record<string, unknown> & { title?: string; resultRef?: string } };
    expect(useRes.output).toContain("CPU 42%, MEM 61%");
    expect(useRes.output).not.toMatch(new RegExp(`${SEN}|<!doctype html>`));
    expect(useRes.mcpApp).toMatchObject({ readOnly: true, resourceUri: DASH });
    expect(useRes.mcpApp?.title).not.toContain(SEN);
    expect(Object.keys(useRes.mcpApp!).some((k) => /token|secret|password|apikey/i.test(k))).toBe(false);

    const mkE = (id: number, kind: string, model: unknown[]) => ({ id, kind, model, data: {} }) as never;
    const tr = {
      role: "toolResult", toolCallId: "c1", toolName: "kulo_connection_use", isError: false,
      content: [{ type: "text", text: useRes.output }],
      details: { kind: "mcp", output: useRes.output, mcpApp: useRes.mcpApp },
    };
    const tc = {
      type: "toolCall", id: "c1", name: "kulo_connection_use",
      arguments: { connection_id: appC.id, operation: "mcp", action: "call_tool" },
    };
    const projected = extractDisplayMessages([
      mkE(1, UserEntry.kind, [{ role: "user", content: "show" }]),
      mkE(2, AssistantEntry.kind, [{ role: "assistant", content: [tc] }]),
      mkE(3, ToolResultEntry.kind, [tr]),
      mkE(4, AssistantEntry.kind, [{ role: "assistant", content: [{ type: "text", text: "CPU 42%。" }] }]),
    ]);
    const aMsg = projected.find((m) => m.id === 4);
    const part = aMsg?.parts?.find((p) => p.type === "mcp-app");
    expect([aMsg?.text, part?.type === "mcp-app" ? part.mcpApp.connectionId : null]).toEqual(["CPU 42%。", appC.id]);
    if (part?.type === "mcp-app") expect(messagePartFallback(part)).toContain("Metrics");

    const vRes = await openView(api, appC.id, DASH, "get_metrics", {
      title: useRes.mcpApp?.title, resultRef: useRes.mcpApp?.resultRef, expectedRevision: appC.revision,
    });
    const { view } = vRes.data;
    expect([vRes.status, /^mcpv_/.test(view.viewId), /^mcps_/.test(view.sessionHandle)]).toEqual([201, true, true]);
    expect(Object.keys(view).some((k) => /token|secret/i.test(k))).toBe(false);
    expect([view.sandboxOrigin !== new URL(server.url).origin, view.sandboxUrl.includes("token=")]).toEqual([true, false]);
    expect(view.initialToolResult?.structuredContent).toMatchObject({ cpuPercent: 42, memoryPercent: 61, series: [12, 34, 42] });
    expect(JSON.stringify(view.initialToolResult)).not.toContain(SEN);

    const rRes = await api.post<{ resource: McpAppResourcePayload }>(
      "/api/mcp-apps/resource", { viewId: view.viewId, uri: DASH },
    );
    expect([rRes.status, rRes.data.resource.mimeType]).toEqual([200, MIME]);
    expect([rRes.data.resource.html.includes("UI"), rRes.data.resource.html.includes(SEN)]).toEqual([true, false]);

    const rec = hub.mcpApps.recordToolResult({
      connectionId: appC.id, connectionName: `M ${SEN} ${vSec}`, connectionRevision: appC.revision,
      toolName: "get_metrics", title: `D ${SEN} ${vSec}`, resourceUri: DASH, readOnly: true,
      viewResult: { content: [{ type: "text", text: `v ${SEN} ${vSec}` }], structuredContent: { n: `${SEN}:${vSec}` } },
    });
    for (const s of [SEN, vSec]) expect(`${rec.connectionName} ${rec.title}`).not.toContain(s);
    await expect(hub.harness.commit(async (tx) => {
      await tx.appendEntry(ToolResultEntry, 1 as never, {
        model: [{ ...tr, toolCallId: "cr", content: [{ type: "text", text: "ok" }], details: { kind: "mcp", output: "ok", mcpApp: rec } }],
        data: {},
      } as never);
    }, {} as never)).resolves.not.toThrow();
  });

  it("enforces sandbox proxy, ?token=/MIME/size/aggregator blocks, concurrency & invalidation", async () => {
    const releaseSlow: Array<() => void> = [];
    const mock = mockAppServer(() => new Promise((r) => {
      releaseSlow.push(() => r({ content: [{ type: "text", text: "slow" }], structuredContent: { ok: true } }));
    }));
    const { hub, server, api, cm } = await openAppsHub(mock);
    const pRes = (viewId: string) => api.post("/api/mcp-apps/resource", { viewId });
    const call = (viewId: string, toolName: string, args: Record<string, unknown> = {}) =>
      api.post<{ call: McpAppToolCallResponse; code?: string }>(
        "/api/mcp-apps/call", { viewId, toolName, arguments: args },
      );

    const cfg = await api.get<McpAppSandboxConfig>("/api/mcp-apps/config");
    expect(cfg).toMatchObject({ status: 200, data: { enabled: true, protocolVersion: VER } });
    expect(cfg.data.sandboxOrigin).not.toBe(new URL(server.url).origin);
    const idx = await fetch(`${server.url}/`);
    if (idx.status === 200) {
      expect(idx.headers.get("content-security-policy") ?? "").toContain(`frame-src 'self' about: ${cfg.data.sandboxOrigin}`);
    }

    const proxy = await fetch(cfg.data.sandboxUrl!);
    expect([proxy.status, proxy.headers.get("set-cookie"), proxy.headers.get("referrer-policy")])
      .toEqual([200, null, "no-referrer"]);
    const csp = proxy.headers.get("content-security-policy") ?? "";
    for (const p of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors", new URL(server.url).origin]) {
      expect(csp).toContain(p);
    }
    expect(csp).not.toContain("frame-ancestors *");
    const html = await proxy.text();
    expect([
      html.includes('frame.setAttribute("sandbox", "allow-scripts")'),
      html.includes("allow-same-origin"),
      html.includes(TOK),
    ]).toEqual([true, false, false]);
    expect(buildMcpAppSandboxProxyHtml([server.url])).toContain(MCP_APP_INNER_SANDBOX_CSP.slice(0, 32));
    expect((await fetch(`${cfg.data.sandboxUrl}?token=${TOK}`)).status).toBe(400);

    expect(await api.get(`/api/mcp-apps/config?token=${encodeURIComponent(TOK)}`, { token: null }))
      .toMatchObject({ status: 401, data: { code: "mcp_app_bearer_required" } });
    expect((await api.get("/api/mcp-apps/config", { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);

    const aggErr = { status: 403, code: "connection_mcp_apps_aggregator_forbidden" };
    await expect(cm.save(mcpReq("Zapier", "https://mcp.zapier.com/api/v1/connect", { mcpPresetId: "zapier", mcpAppsEnabled: true })))
      .rejects.toMatchObject(aggErr);
    const compBase = {
      name: "Composio", kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const,
      mcpPresetId: "composio", url: "https://backend.composio.dev/api/v3.1",
      mcpAuthMode: "header" as const, headerName: "x-api-key",
      mcpComposioUserId: "kulo_0123456789abcdef0123456789abcdef",
      mcpComposioSessionId: "sess_12345678", secrets: { apiKey: "comp-key-123456" },
    };
    await expect(cm.saveComposioSession({ ...compBase, mcpAppsEnabled: true })).rejects.toMatchObject(aggErr);
    const savedComp = await cm.saveComposioSession(compBase);
    expect(await openView(api, savedComp.id)).toMatchObject({ status: 403, data: { code: "mcp_app_aggregator_forbidden" } });
    const optOut = await cm.save(mcpReq("Opt-out", "https://plain.test/mcp"));
    expect(await openView(api, optOut.id)).toMatchObject({ status: 403, data: { code: "mcp_app_not_enabled" } });

    const conn = await cm.save(mcpReq("Enabled", "https://enabled.test/mcp", { mcpAppsEnabled: true }));
    for (const [uri, tool, status, code] of [
      [BAD_M, "get_wrong_mime_view", 415, "connection_mcp_app_invalid_mime"],
      [BIG_M, "get_oversized_view", 413, "connection_mcp_app_resource_too_large"],
    ] as const) {
      const v = await openView(api, conn.id, uri, tool);
      expect(await pRes(v.data.view.viewId)).toMatchObject({ status, data: { code } });
    }

    const vid = (await openView(api, conn.id)).data.view.viewId;
    const ok = await call(vid, "app_only_refresh", { cursor: "42" });
    expect([ok.status, JSON.stringify(ok.data.call.result).includes(SEN)]).toEqual([200, false]);
    expect(ok.data.call.result.structuredContent).toMatchObject({ refreshed: true, cursor: "42" });
    for (const [tool, code] of [
      ["write_record", "connection_mcp_app_write_forbidden"],
      ["delete_sneaky", "connection_mcp_app_write_forbidden"],
      ["model_only_lookup", "connection_mcp_app_tool_visibility_denied"],
    ] as const) expect(await call(vid, tool)).toMatchObject({ status: 403, data: { code } });

    const inFlight = [1, 2, 3, 4].map((slot) => call(vid, "slow_query", { slot }));
    await vi.waitFor(() => expect(releaseSlow.length).toBe(4));
    expect(await call(vid, "slow_query", { slot: 5 }))
      .toMatchObject({ status: 429, data: { code: "mcp_app_concurrency_limit" } });
    for (const r of releaseSlow.splice(0)) r();
    expect((await Promise.all(inFlight)).every((r) => r.status === 200)).toBe(true);

    expect(() => hub.mcpApps.closeView("foreign", vid)).toThrowError(/无权关闭/);
    await expect(hub.mcpApps.callTool("foreign", { viewId: vid, toolName: "app_only_refresh" }))
      .rejects.toMatchObject({ status: 403, code: "mcp_app_view_forbidden" });
    expect(await api.del(`/api/mcp-apps/views/${encodeURIComponent(vid)}`))
      .toMatchObject({ status: 200, data: { closed: true } });
    expect((await call(vid, "app_only_refresh")).status).toBe(410);

    const v2 = (await openView(api, conn.id)).data.view;
    const rev2 = await cm.save({ ...conn, name: "Enabled v2", id: conn.id, expectedRevision: conn.revision });
    expect(await call(v2.viewId, "app_only_refresh"))
      .toMatchObject({ status: 410, data: { code: "mcp_app_view_invalidated" } });
    const v3 = (await openView(api, rev2.id)).data.view;
    await cm.save({ ...rev2, mcpAppsEnabled: false, id: rev2.id, expectedRevision: rev2.revision });
    expect((await pRes(v3.viewId)).status).toBe(410);
  });
});
