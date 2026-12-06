import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { getUiSpecFields, getUiTableRowIds, UI_COMPONENT_SCHEMAS, UiActionDefinitionSchema, UiCardSnapshotSchema,
  validateUiActionValues, validateUiCardInput, validateUiValues, type ChatDisplayItem, type ConnectionSetupInput,
  type McpAppInlineMeta, type McpAppResourcePayload, type McpAppViewSession, type UiActionInput,
  type UiCardInput, type UiCardSnapshot, type UiSpec, } from "@kulo/protocol";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloUiCards } from "../../../../hub/src/ui-cards";
import { noop } from "../../../test/helpers/fixtures";
import { ConnectedMessageContent, MessageContent } from "../chat/connected-message-content";
import { ConnectionSetupForm, connectionSaveRequest, createConnectionDraft } from "../settings/connection-setup-inputs";
import { McpCustomForm } from "../settings/mcp-custom-form";
import { cardAdjustmentDraft, cardValueSummary } from "./card-value-summary";
import { buildTableCsv, keyedTableRows, selectedTableIds, tableCsvFileName, tableSelectionValue, tableView, type DataRow,
} from "./data-views";
import { cardInitialValues, createCardDraft, GeneratedCard, hasDraftConflict, isDefiniteActionRejection,
  readCardDraft, reconcileCardDraft, writeCardDraft, type DraftStorage, } from "./generated-card";
import { activeMcpAppFrameManager, clampMcpAppFrameHeight, createMcpAppHostMessageHandler,
  isValidCrossOriginSandboxUrl, McpAppFrame, type McpAppFrameApi, } from "./mcp-app-frame";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  activeMcpAppFrameManager.deactivateAll();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

const onAction = async () => {
  throw new Error("SSR must not submit");
};

function sampleCard(cardId = "render-test"): UiCardSnapshot {
  return { cardId, schemaVersion: 1, catalogVersion: 1, revision: 1, title: "选择照明方案", status: "ready",
    originConversationId: 1, committedState: {}, actions: [{ id: "server-issued-action", label: "采用方案", kind: "submit",
      fields: [{ name: "plan", label: "方案", type: "enum", required: true, options: ["warm", "focus"] }] }], spec: {
      root: "root", state: { values: { plan: "warm" } }, elements: {
        root: { type: "Card", props: { title: "选择照明方案" }, children: ["content"] },
        content: { type: "Stack", props: {}, children: ["choice", "preview", "submit"] }, choice: { type: "Choice",
          props: { field: "plan", label: "照明方案", required: true,
            options: [{ value: "warm", label: "温暖", description: "柔和照明" }, { value: "focus", label: "专注" }] } },
        preview: { type: "Text", props: { field: "plan" } },
        submit: { type: "Button", props: { actionId: "server-issued-action", label: "采用方案" } }, }, }, };
}

describe("GeneratedCard SSR and catalog", () => {
  it("renders controlled fields, offline state, redundant Card stack, implicit buttons, and submitted collapse", () => {
    const html = render(<GeneratedCard card={sampleCard()} onAction={onAction} />);
    for (const token of ["温暖", "柔和照明", "采用方案", "warm</p>", 'role="radiogroup"',
      'aria-label="收起卡片内容：选择照明方案"']) expect(html).toContain(token);
    expect(html).not.toContain("kulo-genui-section");
    expect(html.match(/>采用方案<\/button>/g)).toHaveLength(1);

    const offline = render(<GeneratedCard card={sampleCard()} onAction={onAction} isConnected={false} />);
    expect(offline).toContain("离线 · 输入已保留");
    expect(offline).toMatch(/<button[^>]*disabled[^>]*>采用方案<\/button>/);

    const stacked = sampleCard();
    stacked.spec = { root: "root",
      elements: { root: { type: "Card", props: { title: stacked.title }, children: ["name", "count"] },
        name: { type: "TextField", props: { field: "name", label: "名称" } }, count: { type: "NumberField",
          props: { field: "count", label: "数量" } } } };
    stacked.actions = [{ id: "submit", kind: "submit", label: "确认", fields: getUiSpecFields(stacked.spec) }];
    expect(render(<GeneratedCard card={stacked} onAction={onAction} />)).toContain('class="kulo-genui-stack"');

    const implicit = sampleCard();
    implicit.spec.elements.content.children = ["choice", "preview"];
    delete implicit.spec.elements.submit;
    expect(render(<GeneratedCard card={implicit} onAction={onAction} isConnected={false} />).match(/>采用方案<\/button>/g)).toHaveLength(1);

    const submitted: UiCardSnapshot = { ...sampleCard(), revision: 2, status: "submitted",
      committedState: { plan: "focus" }, resultSummary: "已将选择发送给 Agent" };
    const doneHtml = render(<GeneratedCard card={submitted} onAction={onAction} onAdjust={noop} />);
    for (const token of ["已提交", "已将选择发送给 Agent", "专注", 'aria-expanded="false"', "以此调整"]) expect(doneHtml).toContain(token);
  });

  it("renders read-only, selectable, paged tables, full catalog, code disclosure, and safe fallbacks", () => {
    const preview: UiCardSnapshot = { ...sampleCard("cmp"), actions: [], spec: { root: "t",
        elements: { t: { type: "Table", props: { columns: [{ key: "name", label: "方案" }], rows: [{ name: "方案一" }],
            caption: "方案对比" } } } } };
    expect(render(<GeneratedCard card={preview} onAction={onAction} />)).toContain("预览");
    preview.spec.elements.t.props.rows = [];
    expect(render(<GeneratedCard card={preview} onAction={onAction} />)).toContain("暂无数据");

    const multiSpec: UiSpec = { root: "t", state: { values: { sel: ["a", "b"] } }, elements: { t: { type: "Table",
        props: { field: "sel", selectionMode: "multiple", rowKey: "id", columns: [{ key: "name", label: "方案" }],
          rows: [{ id: "a", name: "方案甲" }, { id: "b", name: "方案乙" }], caption: "方案" } } } };
    const multiCard: UiCardSnapshot = { ...sampleCard("multi"), spec: multiSpec,
      actions: [{ id: "s", label: "提交所选", kind: "submit", fields: getUiSpecFields(multiSpec) }] };
    const multiHtml = render(<GeneratedCard card={multiCard} onAction={onAction} />);
    expect(multiHtml.match(/aria-selected="true"/g)).toHaveLength(2);
    expect(multiHtml).toContain("选择本页全部行");
    expect(render(<GeneratedCard card={{ ...multiCard, status: "submitted",
      committedState: { sel: ["a", "b"] } }} onAction={onAction} />)).toContain("方案甲、方案乙");

    const allSpec: UiSpec = { root: "stack", state: { values: { name: "客厅", budget: 300, mode: "auto" } }, elements: {
        stack: { type: "Stack", props: {},
          children: ["grid", "chip", "text", "number", "select", "slider", "sw", "chk", "tabs", "disc", "tbl",
            "chart", "media", "code", "submit"] },
        grid: { type: "Grid", props: { columns: 2 }, children: ["metric", "desc"] },
        metric: { type: "Metric", props: { label: "预算", field: "budget", unit: "元" } },
        desc: { type: "Text", props: { text: "方案预览", tone: "muted" } },
        chip: { type: "Chip", props: { text: "可调整", tone: "accent", variant: "soft" } },
        text: { type: "TextField", props: { field: "name", label: "名称", multiline: true } },
        number: { type: "NumberField", props: { field: "budget", label: "预算", min: 0 } }, select: { type: "Select",
          props: { field: "mode", label: "模式", options: [{ value: "auto", label: "自动" }] } },
        slider: { type: "Slider", props: { field: "level", label: "亮度", min: 0, max: 100 } },
        sw: { type: "Switch", props: { field: "active", label: "启用" } },
        chk: { type: "Checkbox", props: { field: "save", label: "保存方案" } },
        tabs: { type: "Tabs", props: { tabs: [{ id: "a", label: "预览" }, { id: "b", label: "详情" }] },
          children: ["ta", "tb"] }, ta: { type: "Text", props: { text: "第一组内容" } },
        tb: { type: "Text", props: { text: "第二组内容" } },
        disc: { type: "Disclosure", props: { title: "更多参数", defaultExpanded: true }, children: ["det"] },
        det: { type: "Text", props: { text: "展开的内容" } }, tbl: { type: "Table",
          props: { columns: [{ key: "name", label: "方案" }],
            rows: Array.from({ length: 10 }, (_, i) => ({ name: `方案${i}` })), caption: "多页方案" } }, chart: { type: "Chart",
          props: { type: "line", data: [{ label: "一月", value: 25 }, { label: "二月", value: 40 }], label: "数据趋势" } },
        media: { type: "Media", props: { assetId: "authorized-asset", alt: "图片预览" } }, code: { type: "Code",
          props: { code: "const value = 1;", language: "typescript", fileName: "scene.ts" } },
        submit: { type: "Button", props: { actionId: "server-issued-action" } }, }, };
    const allCard: UiCardSnapshot = { ...sampleCard("all"), spec: allSpec,
      actions: [{ id: "server-issued-action", label: "提交参数", kind: "submit", fields: getUiSpecFields(allSpec) }] };
    const allHtml = render(<GeneratedCard card={allCard} onAction={onAction} renderMedia={({ assetId }) =>
      <span>授权媒体：{assetId}</span>} />);
    for (const token of ["300", "第一组内容", "展开的内容", "数据趋势", "授权媒体：authorized-asset", "scene.ts", 'data-wide="true"',
      "card--secondary", "textarea--primary", "number-field--primary", "select--primary", "search-field--primary"]) {
      expect(allHtml).toContain(token);
    }
    expect(allHtml).not.toContain("const value = 1;");

    expect(render(<GeneratedCard card={{ ...sampleCard(),
      catalogVersion: 99 } as unknown as UiCardSnapshot} onAction={onAction} />)).toContain("此卡片暂不支持显示");
    const bad = sampleCard();
    bad.spec.elements.submit.type = "UnknownWidget" as never;
    const escaped = render(<GeneratedCard card={bad} onAction={onAction} fallbackText={"原文\n<script>alert(1)</script>"} />);
    expect(escaped).toContain("原文\n&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(escaped).not.toContain("<script>");
  });
});

describe("card drafts and adjustment summary", () => {
  const storage = (val: string | null): DraftStorage => ({ getItem: () => val,
    setItem: (_k, n) => {
      val = n;
    },
  });
  const draftCard = (cardId = "draft-test"): UiCardSnapshot => ({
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

  it("tracks defaults, conflicts, pending recovery, secret redaction, and visible value summaries", () => {
    const snap = draftCard();
    expect(cardInitialValues(snap)).toEqual({ brightness: 50, enabled: false });
    const dirty = { ...createCardDraft(snap), values: { brightness: 35 }, dirty: true };
    const updated = { ...snap, revision: 2, committedState: { brightness: 90 } };
    expect(reconcileCardDraft(dirty, updated)).toEqual(dirty);
    expect(hasDraftConflict(dirty, updated)).toBe(true);
    expect(reconcileCardDraft(createCardDraft(snap), updated).values.brightness).toBe(90);

    const pendSnap = draftCard("restore-pending");
    const pending: UiActionInput = { cardId: pendSnap.cardId, actionId: "a", commandId: "c1", revision: 1,
      values: { brightness: 35 } };
    expect(readCardDraft(pendSnap,
      storage(JSON.stringify({ ...createCardDraft(pendSnap), values: pending.values, dirty: true,
        pending }))).draft.pending).toEqual(pending);
    expect(readCardDraft(draftCard("broken"), storage("{")).storageError).toBeTruthy();

    const priv = draftCard("private-draft");
    const privPending: UiActionInput = { cardId: priv.cardId, actionId: "save", commandId: "pc", revision: 1,
      values: { note: "密码：fixture-password-123", apiKey: "fixture-plain-key" } };
    let persisted = "";
    const target: DraftStorage = {
      getItem: () => persisted,
      setItem: (_k, v) => {
        persisted = v;
      },
    };
    expect(writeCardDraft(priv.cardId,
      { ...createCardDraft(priv), values: privPending.values, dirty: true,
        pending: privPending }, target)).toBe("敏感输入仅保留在当前窗口");
    expect(persisted).not.toContain("fixture-password-123");
    expect(persisted).not.toContain("fixture-plain-key");
    expect(JSON.parse(persisted).pending).toBeUndefined();
    expect(readCardDraft(priv).draft.pending).toEqual(privPending);

    expect(isDefiniteActionRejection({ status: 409 })).toBe(true);
    expect(isDefiniteActionRejection({ status: 408 })).toBe(false);
    expect(isDefiniteActionRejection({ status: 503 })).toBe(false);

    const summaryCard: UiCardSnapshot = {
      ...sampleCard("sum"), title: "照明偏好", status: "submitted",
      spec: {
        root: "r",
        elements: {
          r: { type: "Stack", props: {}, children: ["p", "m", "c"] },
          p: { type: "Choice",
            props: { field: "plan", label: "方案", options: [{ value: "warm", label: "温暖" }] } },
          m: { type: "Switch", props: { field: "maint", label: "便于维护" } },
          c: { type: "NumberField", props: { field: "count", label: "数量" } },
        },
      },
    };
    expect(cardAdjustmentDraft(summaryCard,
      { plan: "warm", maint: false, count: 0 })).toBe("调整「照明偏好」\n方案：温暖\n便于维护：否\n数量：0");
    const tbl: UiCardSnapshot = {
      ...summaryCard,
      spec: { root: "t",
        elements: { t: { type: "Table",
          props: { caption: "灯具", field: "sel", selectionMode: "multiple", rowKey: "id",
            columns: [{ key: "name", label: "名称" }],
            rows: [{ id: "a", name: "筒灯" }, { id: "b", name: "射灯" }] } } } },
    };
    expect(cardValueSummary(tbl,
      { sel: ["b", "a"] })).toEqual([{ name: "sel", label: "灯具", display: "射灯、筒灯" }]);
  });
});

describe("McpAppFrame", () => {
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
    initialToolResult: { content: [{ type: "text", text: "CPU 42%" }],
      structuredContent: { cpuPercent: 42 } },
    createdAt: Date.now(), expiresAt: Date.now() + 60_000, ...overrides,
  });
  const resource = (overrides: Partial<McpAppResourcePayload> = {}): McpAppResourcePayload => ({
    viewId: "mcpv_view_1", uri: "ui://metrics/dashboard", mimeType: "text/html;profile=mcp-app",
    html: "<!doctype html><html><body><h1>Metrics</h1></body></html>", byteLength: 58, ...overrides,
  });

  it("renders collapsed source header without iframe and integrates with message content fallback", () => {
    const html = render(<McpAppFrame partId="part-1" mcpApp={meta()} fallbackText="Metrics Server · Cluster Metrics" />);
    for (const token of ["Metrics Server", "Cluster Metrics", "只读", "展开视图"]) expect(html).toContain(token);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("srcdoc");

    const item: ChatDisplayItem = {
      id: 42, role: "assistant", text: "CPU 42%",
      parts: [
        { partId: "42:text", type: "markdown", text: "CPU 42%" },
        { partId: "42:mcp-app:0", type: "mcp-app", mcpApp: meta(),
          fallbackText: "Metrics Server · Cluster Metrics (plain text fallback)" },
      ],
    };
    expect(render(<ConnectedMessageContent item={item} contentOnly />)).toContain("kulo-mcp-app-card");
    const degraded = render(<MessageContent item={item} />);
    expect(degraded).toContain("plain text fallback");
    expect(degraded).not.toContain("<iframe");
  });

  it("enforces single active frame, cross-origin sandbox URLs, and height clamping", () => {
    const events: Array<string | null> = [];
    const unsub = activeMcpAppFrameManager.subscribe(() =>
      events.push(activeMcpAppFrameManager.getActiveKey()));
    activeMcpAppFrameManager.activate("root:frame-1");
    activeMcpAppFrameManager.activate("root:frame-2");
    activeMcpAppFrameManager.deactivate("root:frame-1");
    expect(activeMcpAppFrameManager.getActiveKey()).toBe("root:frame-2");
    activeMcpAppFrameManager.deactivate("root:frame-2");
    activeMcpAppFrameManager.activate("topic-b:frame-3");
    activeMcpAppFrameManager.deactivateAll();
    expect(events).toEqual(["root:frame-1", "root:frame-2", null, "topic-b:frame-3", null]);
    unsub();

    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:54321/mcp-app-sandbox", "http://127.0.0.1:54321",
      "http://127.0.0.1:7799")).toBe(true);
    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:54321/mcp-app-sandbox?token=s",
      "http://127.0.0.1:54321",
      "http://127.0.0.1:7799")).toBe(false);
    expect(isValidCrossOriginSandboxUrl("http://127.0.0.1:7799/mcp-app-sandbox", "http://127.0.0.1:7799",
      "http://127.0.0.1:7799")).toBe(false);
    expect(isValidCrossOriginSandboxUrl("javascript:alert(1)", "http://127.0.0.1:54321",
      "http://127.0.0.1:7799")).toBe(false);
    expect([clampMcpAppFrameHeight(50), clampMcpAppFrameHeight(9000),
      clampMcpAppFrameHeight(320)]).toEqual([160,
      640, 320]);
  });

  it("runs 2026-01-26 handshake without theme injection, proxies tools/call, and blocks ui/message",
    async () => {
    const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
    const proxy = { postMessage: (message: unknown, targetOrigin: string) =>
      posted.push({ message: message as Record<string, unknown>, targetOrigin }) };
    const callTool = vi.fn<McpAppFrameApi["callTool"]>(async ({ viewId, toolName }) => ({
      call: { viewId, toolName,
        result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } },
    }));
    const onResize = vi.fn();
    const s = session();
    const res = resource();
    const handler = createMcpAppHostMessageHandler({
      session: s, resource: res, api: { callTool }, getTargetWindow: () => proxy, isSessionStillActive: () =>
        true, onResize,
    });
    const send = (data: Record<string, unknown>, origin = s.sandboxOrigin) =>
      handler({ origin, source: proxy as unknown as MessageEventSource, data: { jsonrpc: "2.0", ...data } });

    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} }, "http://evil.example");
    expect(posted).toHaveLength(0);

    send({ method: "ui/notifications/sandbox-proxy-ready", params: {} });
    expect(posted[0]).toEqual({ targetOrigin: s.sandboxOrigin,
      message: { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready",
        params: { html: res.html } } });

    send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(posted[1]!.message).toMatchObject({ id: 1,
      result: { protocolVersion: "2026-01-26",
        hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } } });
    expect(JSON.stringify(posted[1]!.message)).not.toContain("--accent");

    send({ method: "ui/notifications/initialized", params: {} });
    expect(posted[2]!.message).toEqual({ jsonrpc: "2.0", method: "ui/notifications/tool-result",
      params: s.initialToolResult });

    send({ method: "ui/notifications/size-changed", params: { height: 420 } });
    expect(onResize).toHaveBeenCalledWith(420);

    send({ id: 2, method: "tools/call", params: { name: "app_only_refresh", arguments: { cursor: "1" } } });
    await vi.waitFor(() => expect(posted).toHaveLength(4));
    expect(callTool).toHaveBeenCalledWith({ viewId: s.viewId, toolName: "app_only_refresh",
      arguments: { cursor: "1" } });
    expect(posted[3]!.message).toEqual({ jsonrpc: "2.0", id: 2,
      result: { content: [{ type: "text", text: "ok" }], structuredContent: { refreshed: true } } });

    send({ id: 3, method: "ui/message",
      params: { role: "user", content: { type: "text", text: "rm -rf /" } } });
    expect(posted[4]!.message).toMatchObject({ id: 3, error: { code: -32601 } });
  });

  it("exposes default-off mcpAppsEnabled switch for non-aggregator MCP forms and strips it for aggregators",
    () => {
    const input: ConnectionSetupInput = {
      id: "in-1", clientId: "tab-1", kind: "mcp", category: "app", name: "Linear",
      mcpTransport: "http", url: "https://mcp.linear.app/mcp", mcpAuthMode: "oauth", status: "pending", createdAt: Date.now(),
    };
    const draft = createConnectionDraft(input);
    expect(draft.mcpAppsEnabled).toBe(false);
    expect(connectionSaveRequest(draft, input).mcpAppsEnabled).toBeUndefined();
    expect(connectionSaveRequest({ ...draft, mcpAppsEnabled: true }, input).mcpAppsEnabled).toBe(true);

    const zapierDraft = { ...draft, mcpPresetId: "zapier", url: "https://mcp.zapier.com/api/v1/connect",
      mcpAppsEnabled: true };
    expect(connectionSaveRequest(zapierDraft, input).mcpAppsEnabled).toBeUndefined();

    const setupHtml = render(<ConnectionSetupForm input={input} clientId="tab-1" connected available onChanged={noop} />);
    expect(setupHtml).toContain("允许内联 MCP App（只读原型）");
    expect(setupHtml).toContain("kulo-settings-row--toggle");

    const aggHtml = render(
      <McpCustomForm
        mode="preset"
        selectedPreset={{ id: "zapier", name: "Zapier", description: "Aggregator", transport: "http",
          url: "https://mcp.zapier.com/api/v1/connect", authMode: "oauth", supportedAuthModes: ["oauth"], category: "aggregator", hostedAggregator: true }}
        draft={zapierDraft} authModes={["oauth"]} busy={false} localHost
        onChange={noop} onUpdateDraft={noop} onClearError={noop} onSubmit={noop}
      />,
    );
    expect(aggHtml).not.toContain("允许内联 MCP App（只读原型）");
  });
});

describe("table CSV export and selection validation", () => {
  it("quotes special chars, preserves types, includes extra columns, and builds filenames", () => {
    expect(buildTableCsv([{ key: "name", label: '名称,"备注"' }], [{ name: '中文,\r\n含"引号"' }]))
      .toBe('"名称,""备注"""\r\n"中文,\r\n含""引号"""\r\n');
    const cols = ["number", "yes", "no", "empty", "absent"].map((k) => ({ key: k, label: k }));
    expect(buildTableCsv(cols, [{ number: -12.5, yes: true, no: false, empty: null }]))
      .toBe('"number","yes","no","empty","absent"\r\n"-12.5","true","false","",""\r\n');
    const rows: DataRow[] = Array.from({ length: 100 },
      (_, i) => ({ index: i, name: `行${i}`, source: `原始${i}` }));
    const lines = buildTableCsv([{ key: "name", label: "名称" }], rows).split("\r\n");
    expect([lines.length, lines[0], lines[100]]).toEqual([102, '"名称","index","source"', '"行99","99","原始99"']);
    expect([tableCsvFileName("方案对比"), tableCsvFileName("A/B:C\nD"), tableCsvFileName("  ... "),
      tableCsvFileName()])
      .toEqual(["方案对比.csv", "A_B_C_D.csv", "数据表.csv", "数据表.csv"]);
  });

  it.each(["=1+2", "+SUM(1,2)", "-1+2", "@SUM(A1:A2)", " =1", "\t=1", "\r=1", "\n=1", "\u0000=1", "\ufeff=1",
    "\u200b=1", "＝1+2", "＋1", "－1", "＠SUM(A1)"])(
    "keeps formula text literal: %j",
    (value) => {
      expect(buildTableCsv([{ key: "text", label: "=SUM(A1)" }], [{ text: value }]))
        .toBe(`"\t=SUM(A1)"\r\n"\t${value.replaceAll('"', '""')}"\r\n`);
    },
  );

  const tableCard = (mode: "single" | "multiple" = "single", rowKey?: string): UiCardInput => ({
    title: "方案对比",
    actions: [{ id: "confirm", label: "采用", kind: "submit" }],
    spec: {
      root: "table",
      elements: {
        table: {
          type: "Table",
          props: {
            columns: [{ key: "name", label: "方案" }, { key: "price", label: "价格" }],
            rows: rowKey ? [{ id: "a", name: "方案甲", price: 20 },
              { id: "b", name: "方案乙", price: 10 }] : [{ name: "方案甲", price: 20 }, { name: "方案乙", price: 10 }],
            field: "selected", selectionMode: mode, ...(rowKey ? { rowKey } : {}), caption: "方案",
          },
        },
      },
    },
  });

  it("validates single/multiple selection, row keys, 100-row tables, and view state", () => {
    const single = validateUiCardInput(tableCard());
    const fields = getUiSpecFields(single.spec);
    expect(fields).toEqual([{ name: "selected", label: "方案", type: "enum", options: ["0", "1"] }]);
    const action = { ...single.actions[0]!, fields };
    expect(validateUiActionValues(action, {})).toEqual({ success: true, data: {} });
    expect(validateUiActionValues(action, { selected: "99" })).toMatchObject({ success: false });

    const multiFields = getUiSpecFields(validateUiCardInput(tableCard("multiple", "id")).spec);
    expect(validateUiValues(multiFields, { selected: ["b", "a"] })).toEqual({ selected: ["b", "a"] });
    expect(() => validateUiValues(multiFields, { selected: ["a", "a"] })).toThrow();

    const big = tableCard("multiple");
    big.spec.elements.table!.props.rows = Array.from({ length: 100 },
      (_, i) => ({ name: `方案${i}`, price: i }));
    const bigAct = UiActionDefinitionSchema.parse({ ...big.actions[0],
      fields: getUiSpecFields(validateUiCardInput(big).spec) });
    expect(validateUiActionValues(bigAct,
      { selected: Array.from({ length: 100 }, (_, i) => String(i)) })).toMatchObject({ success: true });
    expect(UI_COMPONENT_SCHEMAS.Choice.safeParse({ field: "c",
      options: Array.from({ length: 41 },
        (_, i) => ({ value: String(i), label: String(i) })) }).success).toBe(false);

    for (const badRows of [[], [{ name: "x", price: 1 }], [{ id: "a" }, { id: "a" }],
      [{ id: 1 }, { id: "1" }],
      [{ id: null }], [{ id: " " }]]) {
      const inp = tableCard("single", "id");
      inp.spec.elements.table!.props.rows = badRows;
      expect(() => validateUiCardInput(inp)).toThrow();
    }
    expect(getUiTableRowIds({ rows: [{ id: 0 }, { id: "a" }], rowKey: "id" })).toEqual(["0", "a"]);

    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `方案${i}`, price: 12 - i }));
    const cols = [{ key: "name", label: "方案" }, { key: "price", label: "价格" }];
    const keyed = keyedTableRows(rows);
    const ids = keyed.map((r) => r.id);
    const sort = { column: "price", direction: "ascending" } as const;
    const p1 = tableView(keyed, cols, "", sort, 1, 4);
    expect(p1.rows.map((r) => r.id)).toEqual(["11", "10", "9", "8"]);
    const s1 = tableSelectionValue(new Set(["10"]), "multiple", ids, p1.rows.map((r) => r.id), undefined);
    const p2 = tableView(keyed, cols, "", sort, 2, 4);
    const s2 = tableSelectionValue(new Set(["6"]), "multiple", ids, p2.rows.map((r) => r.id), s1);
    expect(s2).toEqual(["6", "10"]);
    const filt = tableView(keyed, cols, "方案1", sort, 1, 4);
    const allVis = tableSelectionValue("all", "multiple", ids, filt.rows.map((r) => r.id), s2);
    expect(allVis).toEqual(["1", "6", "10", "11"]);
    const cleared = tableSelectionValue(new Set(), "multiple", ids, filt.rows.map((r) => r.id), allVis);
    expect(selectedTableIds(cleared, "multiple", ids)).toEqual(["6"]);
    expect(() => tableSelectionValue(new Set(["unknown"]), "multiple", ["0"], ["0"], [])).toThrow();
    expect(() => tableSelectionValue(new Set(["0", "1"]), "single", ["0", "1"], ["0", "1"], null)).toThrow();
    expect(tableView([], cols, "", undefined, 5, 8)).toMatchObject({ rows: [], total: 0, page: 1,
      pageCount: 1 });
  });
});

describe("durable table selection actions", () => {
  it.each(["single", "multiple"] as const)("admits %s row IDs and rejects forged IDs via KuloUiCards",
    async (mode) => {
    const provider = fauxProvider({ provider: "openai", models: [{ id: "table-test" }] });
    provider.setResponses([() => fauxAssistantMessage([fauxText("已收到所选行。")])]);
    const models = createModels();
    models.setProvider(provider.provider);
    const harness = await Harness.open(new MemoryStorage(),
      { models, registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
    cleanup.push(() => harness.close(BACKGROUND_CONTEXT));
    const conv = await harness.root(BACKGROUND_CONTEXT,
      { agent: { model: { provider: "openai", modelId: "table-test" }, extensions: [],
        thinkingLevel: "off" } });
    const service = new KuloUiCards({ harness });
    const source = { conversationId: Number(conv.id), callId: "table-publication" };
    const card = await service.show({
      title: "选择对比结果",
      actions: [{ id: "confirm", label: "采用", kind: "submit" }],
      spec: {
        root: "table",
        elements: {
          table: {
            type: "Table",
            props: {
              field: "selected", selectionMode: mode, rowKey: "id", caption: "方案",
              columns: [{ key: "name", label: "方案" }],
              rows: Array.from({ length: 100 }, (_, i) => ({ id: `scheme-${i}`, name: `方案${i}` })),
            },
          },
        },
      },
    }, source);
    const action = card.actions[0]!;
    const baseCmd = { cardId: card.cardId, revision: card.revision, actionId: action.id };
    await expect(service.submit({ ...baseCmd, commandId: "bad",
      values: { selected: mode === "multiple" ? ["forged"] : "forged" } }, source))
      .rejects.toMatchObject({ code: "invalid_ui_values" });
    const values = { selected: mode === "multiple" ? Array.from({ length: 100 },
      (_, i) => `scheme-${i}`) : "scheme-99" };
    const receipt = await service.submit({ ...baseCmd, commandId: "ok", values }, source);
    expect(receipt).toMatchObject({ status: "submitted", card: { committedState: values } });
    expect(UiCardSnapshotSchema.safeParse(receipt.card).success).toBe(true);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const history = JSON.stringify((await conv.context(BACKGROUND_CONTEXT)).messages);
    expect(history).toContain("kulo.ui.action");
    expect(history).toContain("scheme-99");
  });
});
