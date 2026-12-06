import { renderToStaticMarkup } from "react-dom/server";
import type { ChatDisplayItem, ConnectionSetupInput, McpAppInlineMeta, McpAppResourcePayload, McpAppViewSession } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedMessageContent } from "../chat/connected-message-content";
import { MessageContent } from "../chat/connected-message-content";
import { ConnectionSetupForm, connectionSaveRequest, createConnectionDraft } from "../settings/connection-setup-inputs";
import { McpCustomForm } from "../settings/mcp-custom-form";
import {
  activeMcpAppFrameManager,
  clampMcpAppFrameHeight,
  createMcpAppHostMessageHandler,
  isValidCrossOriginSandboxUrl,
  McpAppFrame,
  type McpAppFrameApi,
} from "./mcp-app-frame";

afterEach(() => {
  activeMcpAppFrameManager.deactivateAll();
  vi.restoreAllMocks();
});

const meta = (overrides: Partial<McpAppInlineMeta> = {}): McpAppInlineMeta => ({
  connectionId: "conn-metrics-1", connectionName: "Metrics Server", connectionRevision: 2,
  toolName: "get_metrics", resourceUri: "ui://metrics/dashboard", title: "Cluster Metrics",
  resultRef: "mcpr_abc123", readOnly: true, ...overrides,
});

const session = (overrides: Partial<McpAppViewSession> = {}): McpAppViewSession => ({
  viewId: "mcpv_view_1", sessionHandle: "mcps_handle_1", connectionId: "conn-metrics-1",
  connectionName: "Metrics Server", connectionRevision: 2, resourceUri: "ui://metrics/dashboard",
  toolName: "get_metrics", title: "Cluster Metrics", readOnly: true, protocolVersion: "2026-01-26",
  sandboxOrigin: "http://127.0.0.1:54321", sandboxUrl: "http://127.0.0.1:54321/mcp-app-sandbox",
  initialToolResult: { content: [{ type: "text", text: "CPU 42%" }], structuredContent: { cpuPercent: 42 } },
  createdAt: Date.now(), expiresAt: Date.now() + 60_000, ...overrides,
});

const resource = (overrides: Partial<McpAppResourcePayload> = {}): McpAppResourcePayload => ({
  viewId: "mcpv_view_1", uri: "ui://metrics/dashboard", mimeType: "text/html;profile=mcp-app",
  html: "<!doctype html><html><body><h1>Metrics</h1></body></html>", byteLength: 58, ...overrides,
});

describe("McpAppFrame", () => {
  it("renders collapsed source header without iframe and integrates with message content fallback", () => {
    const html = renderToStaticMarkup(<McpAppFrame partId="part-1" mcpApp={meta()} fallbackText="Metrics Server · Cluster Metrics" />);
    for (const token of ["Metrics Server", "Cluster Metrics", "只读", "展开视图"]) expect(html).toContain(token);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("srcdoc");

    const item: ChatDisplayItem = {
      id: 42, role: "assistant", text: "CPU 42%",
      parts: [
        { partId: "42:text", type: "markdown", text: "CPU 42%" },
        { partId: "42:mcp-app:0", type: "mcp-app", mcpApp: meta(), fallbackText: "Metrics Server · Cluster Metrics (plain text fallback)" },
      ],
    };
    expect(renderToStaticMarkup(<ConnectedMessageContent item={item} contentOnly />)).toContain("kulo-mcp-app-card");
    const degraded = renderToStaticMarkup(<MessageContent item={item} />);
    expect(degraded).toContain("plain text fallback");
    expect(degraded).not.toContain("<iframe");
  });

  it("enforces single active frame, cross-origin sandbox URLs, and height clamping", () => {
    const events: Array<string | null> = [];
    const unsub = activeMcpAppFrameManager.subscribe(() => events.push(activeMcpAppFrameManager.getActiveKey()));
    activeMcpAppFrameManager.activate("root:frame-1");
    activeMcpAppFrameManager.activate("root:frame-2");
    activeMcpAppFrameManager.deactivate("root:frame-1");
    expect(activeMcpAppFrameManager.getActiveKey()).toBe("root:frame-2");
    activeMcpAppFrameManager.deactivate("root:frame-2");
    activeMcpAppFrameManager.activate("topic-b:frame-3");
    activeMcpAppFrameManager.deactivateAll();
    expect(events).toEqual(["root:frame-1", "root:frame-2", null, "topic-b:frame-3", null]);
    unsub();

    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:54321/mcp-app-sandbox", "http://127.0.0.1:54321", "http://127.0.0.1:7799")).toBe(true);
    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:54321/mcp-app-sandbox?token=s", "http://127.0.0.1:54321", "http://127.0.0.1:7799")).toBe(false);
    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:7799/mcp-app-sandbox", "http://127.0.0.1:7799", "http://127.0.0.1:7799")).toBe(false);
    expect(isValidCrossOriginSandboxUrl("javascript:alert(1)", "http://127.0.0.1:54321", "http://127.0.0.1:7799")).toBe(false);
    expect([clampMcpAppFrameHeight(50), clampMcpAppFrameHeight(9000), clampMcpAppFrameHeight(320)]).toEqual([160, 640, 320]);
  });

  it("runs 2026-01-26 handshake without theme injection, proxies tools/call, and blocks ui/message", async () => {
    const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
    const proxy = { postMessage: (message: unknown, targetOrigin: string) => posted.push({ message: message as Record<string, unknown>, targetOrigin }) };
    const callTool = vi.fn<McpAppFrameApi["callTool"]>(async ({ viewId, toolName }) => ({
      call: { viewId, toolName, result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } },
    }));
    const onResize = vi.fn();
    const s = session();
    const res = resource();
    const handler = createMcpAppHostMessageHandler({
      session: s, resource: res, api: { callTool }, getTargetWindow: () => proxy, isSessionStillActive: () => true, onResize,
    });
    const send = (data: Record<string, unknown>, origin = s.sandboxOrigin) =>
      handler({ origin, source: proxy as unknown as MessageEventSource, data: { jsonrpc: "2.0", ...data } });

    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} }, "http://evil.example");
    expect(posted).toHaveLength(0);

    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} });
    expect(posted[0]).toEqual({ targetOrigin: s.sandboxOrigin, message: { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: { html: res.html } } });

    send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(posted[1]!.message).toMatchObject({ id: 1, result: { protocolVersion: "2026-01-26", hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } } });
    expect(JSON.stringify(posted[1]!.message)).not.toContain("--accent");

    send({ method: "ui/notifications/initialized", params: {} });
    expect(posted[2]!.message).toEqual({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: s.initialToolResult });

    send({ method: "ui/notifications/size-changed", params: { height: 420 } });
    expect(onResize).toHaveBeenCalledWith(420);

    send({ id: 2, method: "tools/call", params: { name: "app_only_refresh", arguments: { cursor: "1" } } });
    await vi.waitFor(() => expect(posted).toHaveLength(4));
    expect(callTool).toHaveBeenCalledWith({ viewId: s.viewId, toolName: "app_only_refresh", arguments: { cursor: "1" } });
    expect(posted[3]!.message).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } });

    send({ id: 3, method: "ui/message", params: { role: "user", content: { type: "text", text: "rm -rf /" } } });
    expect(posted[4]!.message).toMatchObject({ id: 3, error: { code: -32601 } });
  });

  it("exposes default-off mcpAppsEnabled switch for non-aggregator MCP forms and strips it for aggregators", () => {
    const input: ConnectionSetupInput = {
      id: "in-1", clientId: "tab-1", kind: "mcp", category: "app", name: "Linear",
      mcpTransport: "http", url: "https://mcp.linear.app/mcp", mcpAuthMode: "oauth", status: "pending", createdAt: Date.now(),
    };
    const draft = createConnectionDraft(input);
    expect(draft.mcpAppsEnabled).toBe(false);
    expect(connectionSaveRequest(draft, input).mcpAppsEnabled).toBeUndefined();
    expect(connectionSaveRequest({ ...draft, mcpAppsEnabled: true }, input).mcpAppsEnabled).toBe(true);

    const zapierDraft = { ...draft, mcpPresetId: "zapier", url: "https://mcp.zapier.com/api/v1/connect", mcpAppsEnabled: true };
    expect(connectionSaveRequest(zapierDraft, input).mcpAppsEnabled).toBeUndefined();

    const setupHtml = renderToStaticMarkup(<ConnectionSetupForm input={input} clientId="tab-1" connected available onChanged={() => {}} />);
    expect(setupHtml).toContain("允许内联 MCP App（只读原型）");
    expect(setupHtml).toContain("kulo-settings-row--toggle");

    const aggHtml = renderToStaticMarkup(
      <McpCustomForm
        mode="preset"
        selectedPreset={{ id: "zapier", name: "Zapier", description: "Aggregator", transport: "http", url: "https://mcp.zapier.com/api/v1/connect", authMode: "oauth", supportedAuthModes: ["oauth"], category: "aggregator", hostedAggregator: true }}
        draft={zapierDraft}
        authModes={["oauth"]}
        busy={false}
        localHost
        onChange={() => {}}
        onUpdateDraft={() => {}}
        onClearError={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(aggHtml).not.toContain("允许内联 MCP App（只读原型）");
  });
});
