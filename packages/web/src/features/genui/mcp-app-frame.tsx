import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Card, Chip, Spinner } from "@heroui/react";
import { KULO_VERSION, MCP_APP_PROTOCOL_VERSION, redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { apiRequest } from "../../kulo-api-rest";
import { useI18n } from "../../kulo-i18n";
import "./genui.css";

const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 640;

export interface McpAppFrameApi {
  getConfig(signal?: AbortSignal): Promise<P.McpAppSandboxConfig>;
  createView(body: P.McpAppCreateViewRequest, signal?: AbortSignal): Promise<{ view: P.McpAppViewSession }>;
  readResource(body: P.McpAppReadResourceRequest, signal?: AbortSignal): Promise<{ resource: P.McpAppResourcePayload }>;
  callTool(body: P.McpAppToolCallRequest, signal?: AbortSignal): Promise<{ call: P.McpAppToolCallResponse }>;
  closeView(viewId: string): Promise<{ closed: boolean }>;
}

export const mcpAppRestApi: McpAppFrameApi = {
  getConfig: (signal) => apiRequest<P.McpAppSandboxConfig>("/api/mcp-apps/config", { signal }),
  createView: (body, signal) => apiRequest<{ view: P.McpAppViewSession }>("/api/mcp-apps/views", { method: "POST", body, signal }),
  readResource: (body, signal) => apiRequest<{ resource: P.McpAppResourcePayload }>("/api/mcp-apps/resource", { method: "POST", body, signal }),
  callTool: (body, signal) => apiRequest<{ call: P.McpAppToolCallResponse }>("/api/mcp-apps/call", { method: "POST", body, signal }),
  closeView: (viewId) => apiRequest<{ closed: boolean }>(`/api/mcp-apps/views/${encodeURIComponent(viewId)}`, { method: "DELETE" }),
};

const listeners = new Set<() => void>();
let activeFrameKey: string | null = null;
const setActiveFrameKey = (next: string | null) => {
  if (activeFrameKey === next) return;
  activeFrameKey = next;
  for (const fn of listeners) fn();
};
export const activeMcpAppFrameManager = {
  getActiveKey: () => activeFrameKey,
  activate: (key: string) => setActiveFrameKey(key),
  deactivate: (key: string) => { if (activeFrameKey === key) setActiveFrameKey(null); },
  deactivateAll: () => setActiveFrameKey(null),
  subscribe: (fn: () => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
};

export function isValidCrossOriginSandboxUrl(sandboxUrl: string, sandboxOrigin: string, hostOrigin = typeof window !== "undefined" ? window.location?.origin : undefined): boolean {
  try {
    const url = new URL(sandboxUrl);
    const origin = new URL(sandboxOrigin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin.origin && !url.search && !url.hash && (!hostOrigin || url.origin !== hostOrigin);
  } catch { return false; }
}

export const clampMcpAppFrameHeight = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(value))) : DEFAULT_HEIGHT;

export interface McpAppHostMessageHandlerOptions {
  session: P.McpAppViewSession; resource: P.McpAppResourcePayload; api: Pick<McpAppFrameApi, "callTool">;
  getTargetWindow: () => { postMessage(message: unknown, targetOrigin: string): void } | null | undefined;
  isSessionStillActive: () => boolean; onResize: (height: number) => void; formatCallError?: (cause: unknown) => string;
}

export function createMcpAppHostMessageHandler(options: McpAppHostMessageHandlerOptions) {
  const { session, resource, api, getTargetWindow, isSessionStillActive, onResize } = options;
  let resourceSent = false;
  let toolResultSent = false;
  const post = (payload: Record<string, unknown>) => getTargetWindow()?.postMessage({ jsonrpc: "2.0", ...payload }, session.sandboxOrigin);

  return (event: Pick<MessageEvent, "origin" | "source" | "data">) => {
    const target = getTargetWindow();
    if (event.origin !== session.sandboxOrigin || !target || event.source !== target) return;
    const msg = event.data as { jsonrpc?: unknown; id?: string | number; method?: unknown; params?: Record<string, unknown> } | null;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;

    if (msg.method === "ui/notifications/sandbox-proxy-ready") {
      if (resourceSent) return;
      resourceSent = true;
      return post({ method: "ui/notifications/sandbox-resource-ready", params: { html: resource.html, ...(resource.csp ? { csp: resource.csp } : {}) } });
    }
    if (msg.method === "ui/initialize" && msg.id !== undefined) {
      return post({
        id: msg.id,
        result: { protocolVersion: MCP_APP_PROTOCOL_VERSION, hostInfo: { name: "Kulo", version: KULO_VERSION }, hostCapabilities: { serverTools: {} }, hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } },
      });
    }
    if (msg.method === "ui/notifications/initialized") {
      if (!toolResultSent && session.initialToolResult) {
        toolResultSent = true;
        post({ method: "ui/notifications/tool-result", params: session.initialToolResult });
      }
      return;
    }
    if (msg.method === "ui/notifications/size-changed") return onResize(clampMcpAppFrameHeight(msg.params?.height));
    if (msg.method === "tools/call" && msg.id !== undefined) {
      const callId = msg.id;
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const raw = msg.params?.arguments;
      const args = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
      void api.callTool({ viewId: session.viewId, toolName, ...(args ? { arguments: args } : {}) }).then(
        ({ call }) => { if (isSessionStillActive()) post({ id: callId, result: call.result }); },
        (cause: unknown) => {
          if (!isSessionStillActive()) return;
          const rawMsg = options.formatCallError ? options.formatCallError(cause) : cause instanceof Error ? cause.message : "Read-only tool call failed";
          post({ id: callId, error: { code: -32000, message: redactSensitiveText(rawMsg) } });
        },
      );
      return;
    }
    if (msg.id !== undefined) post({ id: msg.id, error: { code: -32601, message: "Method not supported in read-only inline MCP App" } });
  };
}

export interface McpAppFrameProps {
  partId: string; mcpApp: P.McpAppInlineMeta; fallbackText: string; connected?: boolean; conversationKey?: string; api?: McpAppFrameApi;
}

export function McpAppFrame({ partId, mcpApp, fallbackText, connected = true, conversationKey = "root", api = mcpAppRestApi }: McpAppFrameProps) {
  const { t } = useI18n();
  const frameKey = `${conversationKey}:${partId}`;
  const isActive = useSyncExternalStore(activeMcpAppFrameManager.subscribe, activeMcpAppFrameManager.getActiveKey, () => null) === frameKey;
  const [viewState, setViewState] = useState<{ loading: boolean; error: string | null; session: P.McpAppViewSession | null; resource: P.McpAppResourcePayload | null }>({ loading: false, error: null, session: null, resource: null });
  const [frameHeight, setFrameHeight] = useState(DEFAULT_HEIGHT);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const sessionRef = useRef<P.McpAppViewSession | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const teardown = useCallback((nextError?: string | null) => {
    abortRef.current?.abort();
    abortRef.current = null;
    const current = sessionRef.current;
    sessionRef.current = null;
    setViewState((prev) => ({ loading: false, error: nextError === undefined ? prev.error : nextError, session: null, resource: null }));
    if (current) void api.closeView(current.viewId).catch(() => undefined);
  }, [api]);

  useEffect(() => () => {
    activeMcpAppFrameManager.deactivate(frameKey);
    teardown();
  }, [frameKey, teardown]);

  useEffect(() => {
    if (!isActive || !connected) {
      if (isActive) activeMcpAppFrameManager.deactivate(frameKey);
      teardown();
      return;
    }
    let alive = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setViewState({ loading: true, error: null, session: null, resource: null });
    setFrameHeight(DEFAULT_HEIGHT);

    void (async () => {
      try {
        const { view } = await api.createView({
          connectionId: mcpApp.connectionId, resourceUri: mcpApp.resourceUri, toolName: mcpApp.toolName,
          ...(mcpApp.title ? { title: mcpApp.title } : {}), ...(mcpApp.resultRef ? { resultRef: mcpApp.resultRef } : {}),
          expectedRevision: mcpApp.connectionRevision,
        }, ctrl.signal);
        if (!alive || ctrl.signal.aborted) return void api.closeView(view.viewId).catch(() => undefined);
        if (!isValidCrossOriginSandboxUrl(view.sandboxUrl, view.sandboxOrigin)) {
          void api.closeView(view.viewId).catch(() => undefined);
          throw new Error(t("沙箱代理地址不是有效的异源回环地址。", "Sandbox proxy URL is not a valid cross-origin address."));
        }
        sessionRef.current = view;
        const { resource } = await api.readResource({ viewId: view.viewId, uri: view.resourceUri }, ctrl.signal);
        if (!alive || ctrl.signal.aborted) return void api.closeView(view.viewId).catch(() => undefined);
        setViewState({ loading: false, error: null, session: view, resource });
      } catch (cause) {
        if (alive && !ctrl.signal.aborted) teardown(redactSensitiveText(cause instanceof Error ? cause.message : t("无法加载只读视图", "Unable to load read-only view")));
      }
    })();

    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [isActive, connected, frameKey, mcpApp, api, t, teardown]);

  useEffect(() => {
    const { session, resource } = viewState;
    if (!isActive || !session || !resource) return;
    const handleMessage = createMcpAppHostMessageHandler({
      session, resource, api, getTargetWindow: () => iframeRef.current?.contentWindow,
      isSessionStillActive: () => sessionRef.current?.viewId === session.viewId, onResize: setFrameHeight,
      formatCallError: (cause) => (cause instanceof Error ? cause.message : t("只读工具调用失败", "Read-only tool call failed")),
    });
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [isActive, viewState.session, viewState.resource, api, t]);

  const displayTitle = mcpApp.title?.trim() || mcpApp.toolName;
  const toggleView = () => {
    setViewState((prev) => ({ ...prev, error: null }));
    if (isActive) {
      activeMcpAppFrameManager.deactivate(frameKey);
      teardown(null);
    } else if (connected) activeMcpAppFrameManager.activate(frameKey);
  };

  return (
    <Card className="kulo-mcp-app-card" aria-label={`${mcpApp.connectionName} · ${displayTitle}`}>
      <Card.Header className="flex flex-row flex-wrap items-center gap-2 p-0">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <Card.Title className="min-w-0 shrink text-sm font-semibold break-words">{mcpApp.connectionName}</Card.Title>
          <span className="min-w-0 flex-1 truncate text-xs text-muted">{displayTitle}</span>
        </div>
        <Chip size="sm" variant="soft">{t("只读", "Read-only")}</Chip>
        <Button size="sm" variant={isActive ? "ghost" : "secondary"} isDisabled={!isActive && !connected} aria-label={isActive ? t(`收起 ${mcpApp.connectionName} 视图`, `Collapse ${mcpApp.connectionName} view`) : t(`展开 ${mcpApp.connectionName} 视图`, `Open ${mcpApp.connectionName} view`)} onPress={toggleView}>
          {isActive ? t("收起", "Collapse") : t("展开视图", "Open view")}
        </Button>
      </Card.Header>
      {viewState.error && <Card.Content className="min-w-0 gap-3"><StatusAlert status="danger">{viewState.error}</StatusAlert>{fallbackText && <p className="kulo-genui-fallback">{fallbackText}</p>}</Card.Content>}
      {isActive && viewState.loading && <Card.Content className="min-w-0 gap-3"><div className="flex items-center gap-2 text-xs text-muted" role="status"><Spinner size="sm" /><span>{t("正在加载只读视图…", "Loading read-only view…")}</span></div></Card.Content>}
      {isActive && viewState.session && viewState.resource && (
        <Card.Content className="min-w-0 p-0">
          <iframe ref={iframeRef} className="kulo-mcp-app-iframe" src={viewState.session.sandboxUrl} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" title={`${mcpApp.connectionName} · ${displayTitle}`} style={{ height: `${frameHeight}px` }} />
        </Card.Content>
      )}
    </Card>
  );
}
