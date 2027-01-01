import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloUiCards } from "../../../../hub/src/ui-cards";
import { eq, is, len, mo, noop, thr } from "../../../test/helpers/fixtures";
import { cnt, has, ssr } from "../../../test/helpers/ssr-harness";
import { ConnectedMessageContent, MessageContent } from "../chat/connected-message-content";
import { ConnectionSetupForm, connectionSaveRequest, createConnectionDraft } from "../settings/connection-setup-inputs";
import { McpCustomForm } from "../settings/mcp-custom-form";
import { cardAdjustmentDraft, cardValueSummary } from "./card-value-summary";
import * as dv from "./data-views";
import * as gc from "./generated-card";
import * as maf from "./mcp-app-frame";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  maf.activeMcpAppFrameManager.deactivateAll();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

const onAction = async () => { throw new Error("SSR must not submit"); };
const gcHtml = (card: P.UiCardSnapshot, o: Partial<Parameters<typeof gc.GeneratedCard>[0]> = {}) =>
  ssr(<gc.GeneratedCard card={card} onAction={onAction} {...o} />);

function sampleCard(cardId = "render-test"): P.UiCardSnapshot {
  return {
    cardId, schemaVersion: 1, catalogVersion: 1, revision: 1, title: "选择照明方案", status: "ready", originConversationId: 1, committedState: {},
    actions: [{ id: "server-issued-action", label: "采用方案", kind: "submit", fields: [{ name: "plan", label: "方案", type: "enum", required: true, options: ["warm", "focus"] }] }],
    spec: {
      root: "root", state: { values: { plan: "warm" } },
      elements: {
        root: { type: "Card", props: { title: "选择照明方案" }, children: ["content"] },
        content: { type: "Stack", props: {}, children: ["choice", "preview", "submit"] },
        choice: { type: "Choice", props: { field: "plan", label: "照明方案", required: true, options: [{ value: "warm", label: "温暖", description: "柔和照明" }, { value: "focus", label: "专注" }] } },
        preview: { type: "Text", props: { field: "plan" } },
        submit: { type: "Button", props: { actionId: "server-issued-action", label: "采用方案" } },
      },
    },
  };
}

describe("GeneratedCard SSR and catalog", () => {
  it("allows only a Hub-issued standalone rollback in a disabled Agent's history", () => {
    const card = sampleCard("uic_service_test");
    const history = { historyOnly: true };
    const frozen = gcHtml(card, history);
    expect(frozen).toContain("只读");
    expect(frozen).toMatch(/<button[^>]*disabled[^>]*>采用方案<\/button>/);
    card.spec.elements.submit.props.label = "回退";
    card.actions[0].label = "回退";
    expect(gcHtml(card, history)).not.toMatch(/只读|<button[^>]*disabled[^>]*>回退<\/button>/);
    expect(gcHtml({ ...card, cardId: "other" }, history)).toContain("只读");
  });

  it("renders controlled fields, offline state, stacked fields, implicit buttons, collapse", () => {
    const html = gcHtml(sampleCard());
    has(html, ["温暖", "柔和照明", "采用方案", "warm</p>", 'role="radiogroup"', 'aria-label="收起卡片内容：选择照明方案"'], ["kulo-genui-section"]);
    cnt(html, />采用方案<\/button>/g, 1);

    const offline = gcHtml(sampleCard(), { isConnected: false });
    has(offline, ["离线 · 输入已保留"]);
    expect(offline).toMatch(/<button[^>]*disabled[^>]*>采用方案<\/button>/);

    const stacked = sampleCard();
    stacked.spec = {
      root: "root",
      elements: {
        root: { type: "Card", props: { title: stacked.title }, children: ["name", "count"] },
        name: { type: "TextField", props: { field: "name", label: "名称" } },
        count: { type: "NumberField", props: { field: "count", label: "数量" } },
      },
    };
    stacked.actions = [{ id: "submit", kind: "submit", label: "确认", fields: P.getUiSpecFields(stacked.spec) }];
    has(gcHtml(stacked), ['class="kulo-genui-stack"']);

    const implicit = sampleCard();
    implicit.spec.elements.content.children = ["choice", "preview"];
    delete implicit.spec.elements.submit;
    cnt(gcHtml(implicit, { isConnected: false }), />采用方案<\/button>/g, 1);

    has(gcHtml({ ...sampleCard(), revision: 2, status: "submitted", committedState: { plan: "focus" }, resultSummary: "已将选择发送给 Agent" }, { onAdjust: noop }),
      ["已提交", "已将选择发送给 Agent", "专注", 'aria-expanded="false"', "以此调整"]);

    const nonFormCard: P.UiCardSnapshot = {
      ...sampleCard("confirm-only"),
      revision: 2,
      status: "submitted",
      resultSummary: "已确认操作",
      actions: [{ id: "confirm", label: "确认", kind: "submit", fields: [] }],
      spec: {
        root: "root",
        elements: {
          root: { type: "Card", props: { title: "确认操作" }, children: ["msg"] },
          msg: { type: "Text", props: { text: "是否继续执行？" } },
        },
      },
    };
    has(gcHtml(nonFormCard, { onAdjust: noop }), ["已提交", "已确认操作"], ["以此调整"]);
  });

  it("renders read-only/selectable/paged tables, full catalog, code disclosure, fallbacks", () => {
    const preview: P.UiCardSnapshot = {
      ...sampleCard("cmp"), actions: [],
      spec: { root: "t", elements: { t: { type: "Table", props: { columns: [{ key: "name", label: "方案" }], rows: [{ name: "方案一" }], caption: "方案对比" } } } },
    };
    has(gcHtml(preview), ["预览"]);
    preview.spec.elements.t.props.rows = [];
    has(gcHtml(preview), ["暂无数据"]);

    const multiSpec: P.UiSpec = {
      root: "t", state: { values: { sel: ["a", "b"] } },
      elements: { t: { type: "Table", props: { field: "sel", selectionMode: "multiple", rowKey: "id", columns: [{ key: "name", label: "方案" }], rows: [{ id: "a", name: "方案甲" }, { id: "b", name: "方案乙" }], caption: "方案" } } },
    };
    const multiCard: P.UiCardSnapshot = {
      ...sampleCard("multi"), spec: multiSpec, actions: [{ id: "s", label: "提交所选", kind: "submit", fields: P.getUiSpecFields(multiSpec) }],
    };
    const multiHtml = gcHtml(multiCard);
    cnt(multiHtml, /aria-selected="true"/g, 2);
    has(multiHtml, ["选择本页全部行"]);
    has(gcHtml({ ...multiCard, status: "submitted", committedState: { sel: ["a", "b"] } }), ["方案甲、方案乙"]);

    const allSpec: P.UiSpec = {
      root: "stack", state: { values: { name: "客厅", budget: 300, mode: "auto" } },
      elements: {
        stack: { type: "Stack", props: {}, children: ["grid", "chip", "text", "number", "select", "slider", "sw", "chk", "tabs", "disc", "tbl", "chart", "media", "code", "submit"] },
        grid: { type: "Grid", props: { columns: 2 }, children: ["metric", "desc"] },
        metric: { type: "Metric", props: { label: "预算", field: "budget", unit: "元" } },
        desc: { type: "Text", props: { text: "方案预览", tone: "muted" } },
        chip: { type: "Chip", props: { text: "可调整", tone: "accent", variant: "soft" } },
        text: { type: "TextField", props: { field: "name", label: "名称", multiline: true } },
        number: { type: "NumberField", props: { field: "budget", label: "预算", min: 0 } },
        select: { type: "Select", props: { field: "mode", label: "模式", options: [{ value: "auto", label: "自动" }] } },
        slider: { type: "Slider", props: { field: "level", label: "亮度", min: 0, max: 100 } },
        sw: { type: "Switch", props: { field: "active", label: "启用" } },
        chk: { type: "Checkbox", props: { field: "save", label: "保存方案" } },
        tabs: { type: "Tabs", props: { tabs: [{ id: "a", label: "预览" }, { id: "b", label: "详情" }] }, children: ["ta", "tb"] },
        ta: { type: "Text", props: { text: "第一组内容" } }, tb: { type: "Text", props: { text: "第二组内容" } },
        disc: { type: "Disclosure", props: { title: "更多参数", defaultExpanded: true }, children: ["det"] },
        det: { type: "Text", props: { text: "展开的内容" } },
        tbl: { type: "Table", props: { columns: [{ key: "name", label: "方案" }], rows: Array.from({ length: 10 }, (_, i) => ({ name: `方案${i}` })), caption: "多页方案" } },
        chart: { type: "Chart", props: { type: "line", data: [{ label: "一月", value: 25 }, { label: "二月", value: 40 }], label: "数据趋势" } },
        media: { type: "Media", props: { assetId: "authorized-asset", alt: "图片预览" } },
        code: { type: "Code", props: { code: "const value = 1;", language: "typescript", fileName: "scene.ts" } },
        submit: { type: "Button", props: { actionId: "server-issued-action" } },
      },
    };
    const allCard: P.UiCardSnapshot = {
      ...sampleCard("all"), spec: allSpec, actions: [{ id: "server-issued-action", label: "提交参数", kind: "submit", fields: P.getUiSpecFields(allSpec) }],
    };
    has(gcHtml(allCard, { renderMedia: ({ assetId }) => <span>授权媒体：{assetId}</span> }), [
      "300", "第一组内容", "展开的内容", "数据趋势", "授权媒体：authorized-asset", "scene.ts", 'data-wide="true"',
      "card--secondary", "textarea--primary", "number-field--primary", "select--primary", "search-field--primary",
    ], ["const value = 1;"]);

    has(gcHtml({ ...sampleCard(), catalogVersion: 99 } as unknown as P.UiCardSnapshot), ["此卡片暂不支持显示"]);
    const bad = sampleCard();
    bad.spec.elements.submit.type = "UnknownWidget" as never;
    has(gcHtml(bad, { fallbackText: "原文\n<script>alert(1)</script>" }), ["原文\n&lt;script&gt;alert(1)&lt;/script&gt;"], ["<script>"]);
  });
});

describe("card drafts and adjustment summary", () => {
  const storage = (val: string | null): gc.DraftStorage => ({ getItem: () => val, setItem: (_k, n) => { val = n; } });
  const draftCard = (cardId = "draft-test"): P.UiCardSnapshot => ({
    ...sampleCard(cardId), actions: [],
    spec: {
      root: "root", state: { values: { brightness: 50 } },
      elements: {
        root: { type: "Stack", props: {}, children: ["level", "enabled"] },
        level: { type: "Slider", props: { field: "brightness", label: "亮度", min: 10, max: 100 } },
        enabled: { type: "Switch", props: { field: "enabled", label: "启用" } },
      },
    },
  });

  it("tracks defaults, conflicts, pending recovery, secret redaction, value summaries", () => {
    const snap = draftCard();
    eq(gc.cardInitialValues(snap), { brightness: 50, enabled: false });
    const dirty = { ...gc.createCardDraft(snap), values: { brightness: 35 }, dirty: true };
    const updated = { ...snap, revision: 2, committedState: { brightness: 90 } };
    eq(gc.reconcileCardDraft(dirty, updated), dirty);
    is(gc.hasDraftConflict(dirty, updated), true);
    is(gc.reconcileCardDraft(gc.createCardDraft(snap), updated).values.brightness, 90);

    const pendSnap = draftCard("restore-pending");
    const pending: P.UiActionInput = { cardId: pendSnap.cardId, actionId: "a", commandId: "c1", revision: 1, values: { brightness: 35 } };
    eq(gc.readCardDraft(pendSnap, storage(JSON.stringify({ ...gc.createCardDraft(pendSnap), values: pending.values, dirty: true, pending }))).draft.pending, pending);
    expect(gc.readCardDraft(draftCard("broken"), storage("{")).storageError).toBeTruthy();

    const priv = draftCard("private-draft");
    const privPending: P.UiActionInput = { cardId: priv.cardId, actionId: "save", commandId: "pc", revision: 1, values: { note: "密码：fixture-password-123", apiKey: "fixture-plain-key" } };
    let persisted = "";
    const target: gc.DraftStorage = { getItem: () => persisted, setItem: (_k, v) => { persisted = v; } };
    is(gc.writeCardDraft(priv.cardId, { ...gc.createCardDraft(priv), values: privPending.values, dirty: true, pending: privPending }, target), "敏感输入仅保留在当前窗口");
    has(persisted, [], ["fixture-password-123", "fixture-plain-key"]);
    is(JSON.parse(persisted).pending, undefined);
    eq(gc.readCardDraft(priv).draft.pending, privPending);
    eq([gc.isDefiniteActionRejection({ status: 409 }), gc.isDefiniteActionRejection({ status: 408 }), gc.isDefiniteActionRejection({ status: 503 })], [true, false, false]);

    const summaryCard: P.UiCardSnapshot = {
      ...sampleCard("sum"), title: "照明偏好", status: "submitted",
      spec: {
        root: "r",
        elements: {
          r: { type: "Stack", props: {}, children: ["p", "m", "c"] },
          p: { type: "Choice", props: { field: "plan", label: "方案", options: [{ value: "warm", label: "温暖" }] } },
          m: { type: "Switch", props: { field: "maint", label: "便于维护" } },
          c: { type: "NumberField", props: { field: "count", label: "数量" } },
        },
      },
    };
    is(cardAdjustmentDraft(summaryCard, { plan: "warm", maint: false, count: 0 }), "调整「照明偏好」\n方案：温暖\n便于维护：否\n数量：0");
    const tbl: P.UiCardSnapshot = {
      ...summaryCard,
      spec: { root: "t", elements: { t: { type: "Table", props: { caption: "灯具", field: "sel", selectionMode: "multiple", rowKey: "id", columns: [{ key: "name", label: "名称" }], rows: [{ id: "a", name: "筒灯" }, { id: "b", name: "射灯" }] } } } },
    };
    eq(cardValueSummary(tbl, { sel: ["b", "a"] }), [{ name: "sel", label: "灯具", display: "射灯、筒灯" }]);
  });
});

describe("McpAppFrame", () => {
  const meta = (o: Partial<P.McpAppInlineMeta> = {}): P.McpAppInlineMeta => ({
    connectionId: "conn-metrics-1", connectionName: "Metrics Server", connectionRevision: 2, toolName: "get_metrics",
    resourceUri: "ui://metrics/dashboard", title: "Cluster Metrics", resultRef: "mcpr_abc123", readOnly: true, ...o,
  });
  const session = (o: Partial<P.McpAppViewSession> = {}): P.McpAppViewSession => ({
    viewId: "mcpv_view_1", sessionHandle: "mcps_handle_1", connectionId: "conn-metrics-1", connectionName: "Metrics Server",
    connectionRevision: 2, resourceUri: "ui://metrics/dashboard", toolName: "get_metrics", title: "Cluster Metrics",
    readOnly: true, protocolVersion: "2026-01-26", sandboxOrigin: "http://127.0.0.1:54321",
    sandboxUrl: "http://127.0.0.1:54321/mcp-app-sandbox",
    initialToolResult: { content: [{ type: "text", text: "CPU 42%" }], structuredContent: { cpuPercent: 42 } },
    createdAt: Date.now(), expiresAt: Date.now() + 60_000, ...o,
  });
  const resource = (o: Partial<P.McpAppResourcePayload> = {}): P.McpAppResourcePayload => ({
    viewId: "mcpv_view_1", uri: "ui://metrics/dashboard", mimeType: "text/html;profile=mcp-app",
    html: "<!doctype html><html><body><h1>Metrics</h1></body></html>", byteLength: 58, ...o,
  });

  it("renders collapsed header, enforces single active frame, validates sandbox & height", () => {
    has(ssr(<maf.McpAppFrame partId="part-1" mcpApp={meta()} fallbackText="Metrics Server · Cluster Metrics" />),
      ["Metrics Server", "Cluster Metrics", "只读", "展开视图"], ["<iframe", "srcdoc"]);

    const item: P.ChatDisplayItem = {
      id: 42, role: "assistant", text: "CPU 42%",
      parts: [{ partId: "42:text", type: "markdown", text: "CPU 42%" }, { partId: "42:mcp-app:0", type: "mcp-app", mcpApp: meta(), fallbackText: "Metrics Server · Cluster Metrics (plain text fallback)" }],
    };
    has(ssr(<ConnectedMessageContent item={item} contentOnly />), ["kulo-mcp-app-card"]);
    has(ssr(<MessageContent item={item} />), ["plain text fallback"], ["<iframe"]);

    const events: Array<string | null> = [];
    const unsub = maf.activeMcpAppFrameManager.subscribe(() => events.push(maf.activeMcpAppFrameManager.getActiveKey()));
    maf.activeMcpAppFrameManager.activate("root:frame-1");
    maf.activeMcpAppFrameManager.activate("root:frame-2");
    maf.activeMcpAppFrameManager.deactivate("root:frame-1");
    is(maf.activeMcpAppFrameManager.getActiveKey(), "root:frame-2");
    maf.activeMcpAppFrameManager.deactivate("root:frame-2");
    maf.activeMcpAppFrameManager.activate("topic-b:frame-3");
    maf.activeMcpAppFrameManager.deactivateAll();
    eq(events, ["root:frame-1", "root:frame-2", null, "topic-b:frame-3", null]);
    unsub();

    for (const [u, so, want] of [
      ["http://127.0.0.1:54321/mcp-app-sandbox", "http://127.0.0.1:54321", true],
      ["http://127.0.0.1:54321/mcp-app-sandbox?token=s", "http://127.0.0.1:54321", false],
      ["http://127.0.0.1:7799/mcp-app-sandbox", "http://127.0.0.1:7799", false],
      ["javascript:alert(1)", "http://127.0.0.1:54321", false],
    ] as const) is(maf.isValidCrossOriginSandboxUrl(u, so, "http://127.0.0.1:7799"), want);
    eq([maf.clampMcpAppFrameHeight(50), maf.clampMcpAppFrameHeight(9000), maf.clampMcpAppFrameHeight(320)], [160, 640, 320]);
  });

  it("runs 2026-01-26 handshake without theme, proxies tools/call, blocks ui/message", async () => {
    const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
    const proxy = { postMessage: (message: unknown, targetOrigin: string) => posted.push({ message: message as Record<string, unknown>, targetOrigin }) };
    const callTool = vi.fn<maf.McpAppFrameApi["callTool"]>(async ({ viewId, toolName }) => ({
      call: { viewId, toolName, result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } },
    }));
    const onResize = vi.fn(), s = session(), res = resource();
    const handler = maf.createMcpAppHostMessageHandler({
      session: s, resource: res, api: { callTool }, getTargetWindow: () => proxy, isSessionStillActive: () => true, onResize,
    });
    const send = (data: Record<string, unknown>, origin = s.sandboxOrigin) =>
      handler({ origin, source: proxy as unknown as MessageEventSource, data: { jsonrpc: "2.0", ...data } });

    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} }, "http://evil.example");
    len(posted, 0);
    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} });
    eq(posted[0], { targetOrigin: s.sandboxOrigin, message: { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: { html: res.html } } });
    send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    mo(posted[1]!.message, { id: 1, result: { protocolVersion: "2026-01-26", hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } } });
    has(JSON.stringify(posted[1]!.message), [], ["--accent"]);
    send({ method: "ui/notifications/initialized", params: {} });
    eq(posted[2]!.message, { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: s.initialToolResult });
    send({ method: "ui/notifications/size-changed", params: { height: 420 } });
    expect(onResize).toHaveBeenCalledWith(420);

    send({ id: 2, method: "tools/call", params: { name: "app_only_refresh", arguments: { cursor: "1" } } });
    await vi.waitFor(() => len(posted, 4));
    expect(callTool).toHaveBeenCalledWith({ viewId: s.viewId, toolName: "app_only_refresh", arguments: { cursor: "1" } });
    eq(posted[3]!.message, { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } });

    send({ id: 3, method: "ui/message", params: { role: "user", content: { type: "text", text: "rm -rf /" } } });
    mo(posted[4]!.message, { id: 3, error: { code: -32601 } });
  });

  it("exposes default-off mcpAppsEnabled switch for MCP & strips for aggregators", () => {
    const input: P.ConnectionSetupInput = {
      id: "in-1", clientId: "tab-1", kind: "mcp", category: "app", name: "Linear",
      mcpTransport: "http", url: "https://mcp.linear.app/mcp", mcpAuthMode: "oauth", status: "pending", createdAt: Date.now(),
    };
    const draft = createConnectionDraft(input);
    is(draft.mcpAppsEnabled, false);
    is(connectionSaveRequest(draft, input).mcpAppsEnabled, undefined);
    is(connectionSaveRequest({ ...draft, mcpAppsEnabled: true }, input).mcpAppsEnabled, true);
    const zapierDraft = { ...draft, mcpPresetId: "zapier", url: "https://mcp.zapier.com/api/v1/connect", mcpAppsEnabled: true };
    is(connectionSaveRequest(zapierDraft, input).mcpAppsEnabled, undefined);

    has(ssr(<ConnectionSetupForm input={input} clientId="tab-1" connected available onChanged={noop} />),
      ["允许内联 MCP App（只读原型）", "kulo-settings-row--toggle"]);
    has(ssr(<McpCustomForm mode="preset"
      selectedPreset={{ id: "zapier", name: "Zapier", description: "Aggregator", transport: "http", url: "https://mcp.zapier.com/api/v1/connect", authMode: "oauth", supportedAuthModes: ["oauth"], category: "aggregator", hostedAggregator: true }}
      draft={zapierDraft} authModes={["oauth"]} busy={false} localHost onChange={noop} onUpdateDraft={noop} onClearError={noop} onSubmit={noop} />),
      [], ["允许内联 MCP App（只读原型）"]);
  });
});

describe("table CSV export, selection validation, and durable KuloUiCards", () => {
  it("quotes special chars, preserves types, includes extra columns, builds filenames", () => {
    is(dv.buildTableCsv([{ key: "name", label: '名称,"备注"' }], [{ name: '中文,\r\n含"引号"' }]), '"名称,""备注"""\r\n"中文,\r\n含""引号"""\r\n');
    const cols = ["number", "yes", "no", "empty", "absent"].map((k) => ({ key: k, label: k }));
    is(dv.buildTableCsv(cols, [{ number: -12.5, yes: true, no: false, empty: null }]), '"number","yes","no","empty","absent"\r\n"-12.5","true","false","",""\r\n');
    const rows: dv.DataRow[] = Array.from({ length: 100 }, (_, i) => ({ index: i, name: `行${i}`, source: `原始${i}` }));
    const lines = dv.buildTableCsv([{ key: "name", label: "名称" }], rows).split("\r\n");
    eq([lines.length, lines[0], lines[100]], [102, '"名称","index","source"', '"行99","99","原始99"']);
    eq([dv.tableCsvFileName("方案对比"), dv.tableCsvFileName("A/B:C\nD"), dv.tableCsvFileName("  ... "), dv.tableCsvFileName()],
      ["方案对比.csv", "A_B_C_D.csv", "数据表.csv", "数据表.csv"]);
  });

  it.each(["=1+2", "+SUM(1,2)", "-1+2", "@SUM(A1:A2)", " =1", "\t=1", "\r=1", "\n=1", "\u0000=1", "\ufeff=1", "\u200b=1", "＝1+2", "＋1", "－1", "＠SUM(A1)"])(
    "keeps formula text literal: %j",
    (value) => is(dv.buildTableCsv([{ key: "text", label: "=SUM(A1)" }], [{ text: value }]), `"\t=SUM(A1)"\r\n"\t${value.replaceAll('"', '""')}"\r\n`),
  );

  const tableCard = (mode: "single" | "multiple" = "single", rowKey?: string): P.UiCardInput => ({
    title: "方案对比",
    actions: [{ id: "confirm", label: "采用", kind: "submit" }],
    spec: {
      root: "table",
      elements: {
        table: {
          type: "Table",
          props: {
            columns: [{ key: "name", label: "方案" }, { key: "price", label: "价格" }],
            rows: rowKey ? [{ id: "a", name: "方案甲", price: 20 }, { id: "b", name: "方案乙", price: 10 }] : [{ name: "方案甲", price: 20 }, { name: "方案乙", price: 10 }],
            field: "selected", selectionMode: mode, ...(rowKey ? { rowKey } : {}), caption: "方案",
          },
        },
      },
    },
  });

  it("validates single/multiple selection, row keys, 100-row tables, view state", () => {
    const single = P.validateUiCardInput(tableCard()), fields = P.getUiSpecFields(single.spec);
    eq(fields, [{ name: "selected", label: "方案", type: "enum", options: ["0", "1"] }]);
    const action = { ...single.actions[0]!, fields };
    eq(P.validateUiActionValues(action, {}), { success: true, data: {} });
    mo(P.validateUiActionValues(action, { selected: "99" }), { success: false });

    const multiFields = P.getUiSpecFields(P.validateUiCardInput(tableCard("multiple", "id")).spec);
    eq(P.validateUiValues(multiFields, { selected: ["b", "a"] }), { selected: ["b", "a"] });
    thr(() => P.validateUiValues(multiFields, { selected: ["a", "a"] }));

    const big = tableCard("multiple");
    big.spec.elements.table!.props.rows = Array.from({ length: 100 }, (_, i) => ({ name: `方案${i}`, price: i }));
    const bigAct = P.UiActionDefinitionSchema.parse({ ...big.actions[0], fields: P.getUiSpecFields(P.validateUiCardInput(big).spec) });
    mo(P.validateUiActionValues(bigAct, { selected: Array.from({ length: 100 }, (_, i) => String(i)) }), { success: true });
    is(P.UI_COMPONENT_SCHEMAS.Choice.safeParse({ field: "c", options: Array.from({ length: 41 }, (_, i) => ({ value: String(i), label: String(i) })) }).success, false);

    for (const badRows of [[], [{ name: "x", price: 1 }], [{ id: "a" }, { id: "a" }], [{ id: 1 }, { id: "1" }], [{ id: null }], [{ id: " " }]]) {
      const inp = tableCard("single", "id");
      inp.spec.elements.table!.props.rows = badRows;
      thr(() => P.validateUiCardInput(inp));
    }
    eq(P.getUiTableRowIds({ rows: [{ id: 0 }, { id: "a" }], rowKey: "id" }), ["0", "a"]);

    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `方案${i}`, price: 12 - i })), cols = [{ key: "name", label: "方案" }, { key: "price", label: "价格" }];
    const keyed = dv.keyedTableRows(rows), ids = keyed.map((r) => r.id), sort = { column: "price", direction: "ascending" } as const;
    const p1 = dv.tableView(keyed, cols, "", sort, 1, 4);
    eq(p1.rows.map((r) => r.id), ["11", "10", "9", "8"]);
    const s1 = dv.tableSelectionValue(new Set(["10"]), "multiple", ids, p1.rows.map((r) => r.id), undefined);
    const p2 = dv.tableView(keyed, cols, "", sort, 2, 4);
    const s2 = dv.tableSelectionValue(new Set(["6"]), "multiple", ids, p2.rows.map((r) => r.id), s1);
    eq(s2, ["6", "10"]);
    const filt = dv.tableView(keyed, cols, "方案1", sort, 1, 4);
    const allVis = dv.tableSelectionValue("all", "multiple", ids, filt.rows.map((r) => r.id), s2);
    eq(allVis, ["1", "6", "10", "11"]);
    eq(dv.selectedTableIds(dv.tableSelectionValue(new Set(), "multiple", ids, filt.rows.map((r) => r.id), allVis), "multiple", ids), ["6"]);
    thr(() => dv.tableSelectionValue(new Set(["unknown"]), "multiple", ["0"], ["0"], []));
    thr(() => dv.tableSelectionValue(new Set(["0", "1"]), "single", ["0", "1"], ["0", "1"], null));
    mo(dv.tableView([], cols, "", undefined, 5, 8), { rows: [], total: 0, page: 1, pageCount: 1 });
  });

  it.each(["single", "multiple"] as const)("admits %s row IDs and rejects forged IDs via KuloUiCards", async (mode) => {
    const provider = fauxProvider({ provider: "openai", models: [{ id: "table-test" }] });
    provider.setResponses([() => fauxAssistantMessage([fauxText("已收到所选行。")])]);
    const models = createModels();
    models.setProvider(provider.provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
    cleanup.push(() => harness.close(BACKGROUND_CONTEXT));
    const conv = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "openai", modelId: "table-test" }, extensions: [], thinkingLevel: "off" } });
    const service = new KuloUiCards({ harness }), source = { conversationId: Number(conv.id), callId: "table-publication" };
    const card = await service.show({
      title: "选择对比结果", actions: [{ id: "confirm", label: "采用", kind: "submit" }],
      spec: {
        root: "table",
        elements: {
          table: {
            type: "Table",
            props: { field: "selected", selectionMode: mode, rowKey: "id", caption: "方案", columns: [{ key: "name", label: "方案" }], rows: Array.from({ length: 100 }, (_, i) => ({ id: `scheme-${i}`, name: `方案${i}` })) },
          },
        },
      },
    }, source);
    const baseCmd = { cardId: card.cardId, revision: card.revision, actionId: card.actions[0]!.id };
    await expect(service.submit({ ...baseCmd, commandId: "bad", values: { selected: mode === "multiple" ? ["forged"] : "forged" } }, source))
      .rejects.toMatchObject({ code: "invalid_ui_values" });
    const values = { selected: mode === "multiple" ? Array.from({ length: 100 }, (_, i) => `scheme-${i}`) : "scheme-99" };
    const receipt = await service.submit({ ...baseCmd, commandId: "ok", values }, source);
    mo(receipt, { status: "submitted", card: { committedState: values } });
    is(P.UiCardSnapshotSchema.safeParse(receipt.card).success, true);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    has(JSON.stringify((await conv.context(BACKGROUND_CONTEXT)).messages), ["kulo.ui.action", "scheme-99"]);
  });
});
