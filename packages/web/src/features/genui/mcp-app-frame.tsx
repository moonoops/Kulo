import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Card, Chip, Spinner } from "@heroui/react";
import { KULO_VERSION, MCP_APP_PROTOCOL_VERSION, redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { apiRequest } from "../../kulo-api-rest";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import "./genui.css";

type Sess = P.McpAppViewSession;
type Res = P.McpAppResourcePayload;
type Sig = AbortSignal;
const DEFAULT_H = 280;
const API = "/api/mcp-apps/";
const N = "ui/notifications/";
const IDLE = { ld: false, err: null as string | null, s: null as Sess | null, r: null as Res | null, h: DEFAULT_H };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export interface McpAppFrameApi {
  getConfig(signal?: Sig): Promise<P.McpAppSandboxConfig>;
  createView(body: P.McpAppCreateViewRequest, signal?: Sig): Promise<{ view: Sess }>;
  readResource(body: P.McpAppReadResourceRequest, signal?: Sig): Promise<{ resource: Res }>;
  callTool(body: P.McpAppToolCallRequest, signal?: Sig): Promise<{ call: P.McpAppToolCallResponse }>;
  closeView(viewId: string): Promise<{ closed: boolean }>;
}
const postApi = <T,>(path: string, body: unknown, signal?: Sig) => apiRequest<T>(`${API}${path}`, { method: "POST", body, signal });
const closeView = (api: Pick<McpAppFrameApi, "closeView">, id?: string) => { if (id) void api.closeView(id).catch(() => undefined); };
export const mcpAppRestApi: McpAppFrameApi = {
  getConfig: (signal) => apiRequest(`${API}config`, { signal }),
  createView: (body, signal) => postApi("views", body, signal),
  readResource: (body, signal) => postApi("resource", body, signal),
  callTool: (body, signal) => postApi("call", body, signal),
  closeView: (id) => apiRequest(`${API}views/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
const ls = new Set<() => void>();
let curKey: string | null = null;
const setKey = (next: string | null) => {
  if (curKey === next) return;
  curKey = next;
  ls.forEach((fn) => fn());
};
export const activeMcpAppFrameManager = {
  getActiveKey: () => curKey, activate: (k: string) => setKey(k),
  deactivate: (k: string) => { if (curKey === k) setKey(null); }, deactivateAll: () => setKey(null),
  subscribe: (fn: () => void) => {
    ls.add(fn);
    return () => { ls.delete(fn); };
  },
};
const mgr = activeMcpAppFrameManager;
export function isValidCrossOriginSandboxUrl(sandboxUrl: string, sandboxOrigin: string, hostOrigin = typeof window < "u" ? window.location?.origin : undefined) {
  try {
    const u = new URL(sandboxUrl);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === new URL(sandboxOrigin).origin && !u.search && !u.hash && (!hostOrigin || u.origin !== hostOrigin);
  } catch { return false; }
}
export const clampMcpAppFrameHeight = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(160, Math.min(640, Math.round(v))) : DEFAULT_H;
export interface McpAppHostMessageHandlerOptions {
  session: Sess; resource: Res; api: Pick<McpAppFrameApi, "callTool">;
  getTargetWindow: () => { postMessage(message: unknown, targetOrigin: string): void } | null | undefined;
  isSessionStillActive: () => boolean; onResize: (height: number) => void; formatCallError?: (cause: unknown) => string;
}
export function createMcpAppHostMessageHandler({ session: s, resource: r, api, getTargetWindow: getWin, isSessionStillActive: isAlive, onResize, formatCallError: fmtErr }: McpAppHostMessageHandlerOptions) {
  const sent = { r: false, t: false };
  const post = (p: Record<string, unknown>) => getWin()?.postMessage({ jsonrpc: "2.0", ...p }, s.sandboxOrigin);
  return (ev: Pick<MessageEvent, "origin" | "source" | "data">) => {
    const win = getWin();
    const m = ev.data;
    if (ev.origin !== s.sandboxOrigin || !win || ev.source !== win || !isObj(m) || m.jsonrpc !== "2.0" || typeof m.method !== "string") return;
    const { id, method: md, params } = m as { id?: string | number; method: string; params?: Record<string, unknown> };
    const err = (code: number, message: string) => post({ id, error: { code, message } });
    if (md === `${N}sandbox-proxy-ready`) {
      if (!sent.r) {
        sent.r = true;
        post({ method: `${N}sandbox-resource-ready`, params: { html: r.html, ...(r.csp && { csp: r.csp }) } });
      }
    } else if (md === "ui/initialize" && id !== undefined) {
      post({ id, result: { protocolVersion: MCP_APP_PROTOCOL_VERSION, hostInfo: { name: "Kulo", version: KULO_VERSION }, hostCapabilities: { serverTools: {} }, hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } } });
    } else if (md === `${N}initialized`) {
      if (!sent.t && s.initialToolResult) {
        sent.t = true;
        post({ method: `${N}tool-result`, params: s.initialToolResult });
      }
    } else if (md === `${N}size-changed`) onResize(clampMcpAppFrameHeight(params?.height));
    else if (md === "tools/call" && id !== undefined) {
      const a = params?.arguments;
      void api.callTool({ viewId: s.viewId, toolName: typeof params?.name === "string" ? params.name : "", ...(isObj(a) && { arguments: a }) }).then(
        ({ call }) => { if (isAlive()) post({ id, result: call.result }); },
        (c: unknown) => { if (isAlive()) err(-32000, fmtErr ? redactSensitiveText(fmtErr(c)) : formatRedactedError(c, "Read-only tool call failed")); },
      );
    } else if (id !== undefined) err(-32601, "Method not supported in read-only inline MCP App");
  };
}
export interface McpAppFrameProps {
  partId: string; mcpApp: P.McpAppInlineMeta; fallbackText: string; connected?: boolean; conversationKey?: string; api?: McpAppFrameApi;
}
export function McpAppFrame({ partId, mcpApp, fallbackText: fb, connected = true, conversationKey = "root", api = mcpAppRestApi }: McpAppFrameProps) {
  const { t } = useI18n();
  const { connectionId, connectionName: name, resourceUri, toolName, title: ttl, resultRef, connectionRevision: expectedRevision } = mcpApp;
  const key = `${conversationKey}:${partId}`;
  const active = useSyncExternalStore(mgr.subscribe, mgr.getActiveKey, () => null) === key;
  const [{ ld, err, s: sess, r: res, h }, setSt] = useState(IDLE);
  const fRef = useRef<HTMLIFrameElement | null>(null);
  const ctl = useRef<{ s: Sess | null; a: AbortController | null }>({ s: null, a: null });
  const teardown = useCallback((e?: string | null) => {
    const cur = ctl.current;
    cur.a?.abort();
    ctl.current = { s: null, a: null };
    setSt((p) => ({ ...IDLE, err: e === undefined ? p.err : e }));
    closeView(api, cur.s?.viewId);
  }, [api]);
  useEffect(() => () => {
    mgr.deactivate(key);
    teardown();
  }, [key, teardown]);
  useEffect(() => {
    if (!active || !connected) {
      if (active) mgr.deactivate(key);
      teardown();
      return;
    }
    const ctrl = new AbortController();
    const sig = ctrl.signal;
    ctl.current.a = ctrl;
    setSt({ ...IDLE, ld: true });
    void (async () => {
      try {
        const { view } = await api.createView({ connectionId, resourceUri, toolName, ...(ttl && { title: ttl }), ...(resultRef && { resultRef }), expectedRevision }, sig);
        if (sig.aborted) return closeView(api, view.viewId);
        if (!isValidCrossOriginSandboxUrl(view.sandboxUrl, view.sandboxOrigin)) {
          closeView(api, view.viewId);
          throw new Error(t("沙箱代理地址不是有效的异源回环地址。", "Sandbox proxy URL is not a valid cross-origin address."));
        }
        ctl.current.s = view;
        const { resource } = await api.readResource({ viewId: view.viewId, uri: view.resourceUri }, sig);
        if (sig.aborted) return closeView(api, view.viewId);
        setSt((p) => ({ ...p, ld: false, err: null, s: view, r: resource }));
      } catch (c) {
        if (!sig.aborted) teardown(formatRedactedError(c, t("无法加载只读视图", "Unable to load read-only view")));
      }
    })();
    return () => ctrl.abort();
  }, [active, connected, key, mcpApp, api, t, teardown]);
  useEffect(() => {
    if (!active || !sess || !res) return;
    const onMsg = createMcpAppHostMessageHandler({
      session: sess, resource: res, api, getTargetWindow: () => fRef.current?.contentWindow,
      isSessionStillActive: () => ctl.current.s?.viewId === sess.viewId,
      onResize: (nh) => setSt((p) => ({ ...p, h: nh })),
      formatCallError: (c) => (c instanceof Error ? c.message : t("只读工具调用失败", "Read-only tool call failed")),
    });
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [active, sess, res, api, t]);
  const title = ttl?.trim() || toolName;
  const label = `${name} · ${title}`;
  const toggle = () => {
    setSt((p) => ({ ...p, err: null }));
    if (active) {
      mgr.deactivate(key);
      teardown(null);
    } else if (connected) mgr.activate(key);
  };
  return (
    <Card className="kulo-mcp-app-card" aria-label={label}>
      <Card.Header className="flex flex-row flex-wrap items-center gap-2 p-0">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <Card.Title className="min-w-0 shrink text-sm font-semibold break-words">{name}</Card.Title>
          <span className="min-w-0 flex-1 truncate text-xs text-muted">{title}</span>
        </div>
        <Chip size="sm" variant="soft">{t("只读", "Read-only")}</Chip>
        <Button size="sm" variant={active ? "ghost" : "secondary"} isDisabled={!active && !connected} aria-label={t(`${active ? "收起" : "展开"} ${name} 视图`, `${active ? "Collapse" : "Open"} ${name} view`)} onPress={toggle}>
          {active ? t("收起", "Collapse") : t("展开视图", "Open view")}
        </Button>
      </Card.Header>
      {(err || (active && ld)) && (
        <Card.Content className="min-w-0 gap-3">
          {err && <StatusAlert status="danger">{err}</StatusAlert>}
          {err && fb && <p className="whitespace-pre-wrap wrap-anywhere text-sm text-muted">{fb}</p>}
          {active && ld && <div className="flex items-center gap-2 text-xs text-muted" role="status"><Spinner size="sm" /><span>{t("正在加载只读视图…", "Loading read-only view…")}</span></div>}
        </Card.Content>
      )}
      {active && sess && res && (
        <Card.Content className="min-w-0 p-0">
          <iframe ref={fRef} className="w-full min-w-0 rounded-xl border border-border bg-surface" src={sess.sandboxUrl} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" title={label} style={{ height: `${h}px` }} />
        </Card.Content>
      )}
    </Card>
  );
}
