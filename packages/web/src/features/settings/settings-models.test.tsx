import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { eq, makeProvider, makeProviderModel, makeSettings, mo, noop } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import * as aml from "./api-model-list";
import { ManagedModelControls } from "./subconscious-model";
import {
  MAIN_BRAIN_ANTIGRAVITY_LABEL, MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID, MAIN_BRAIN_SUPPORTED_KINDS,
  buildAntigravityMainBrainGroup, buildMainBrainProviderGroups, buildMainModelChangePatch,
  buildMainProviderChangePatch, resolveActiveMainModelSelection,
  chatModelPicker, withMainBrainProviderGroup,
} from "./main-brain-provider-options";
import { canUseModelCredential, modelCredentialScope } from "./model-configuration-card";
import { ModelSelectionFields } from "./model-selection-fields";
import { ModelsModule, ProviderConnectionTable, reconcileDefault, type ProviderConnectionItem } from "./models-module";
import { externalServiceTierLabel } from "./external-agents-list";
import { ProviderCatalogCache, providerCatalogSettingsKey } from "./provider-catalog";
import * as sh from "./settings-helpers";

describe("available and added models panes", () => {
  const model = sh.toProviderModelItem({ id: "refresh-retained-model" });
  const renderAvail = (over: Partial<{
    loading: boolean; hasFetched: boolean; models: P.ProviderModelItem[];
    total: number; error: string; officialCatalog: boolean;
  }> = {}) => {
    const models = over.models ?? [model];
    return ssr(
      <aml.AvailableModelsPane
        compact={false} models={models} total={over.total ?? models.length} selectedKeys={new Set([model.id])}
        loading={over.loading ?? false} hasFetched={over.hasFetched ?? true} error={over.error}
        officialCatalog={over.officialCatalog ?? false} search="" onSearch={noop} disabled={false}
        onDiscover={noop} onSelectionChange={noop} />,
    );
  };

  it.each<readonly [Parameters<typeof renderAvail>[0], string[], string[]]>([
    [{ officialCatalog: true }, ['aria-label="官方模型目录"', 'aria-label="官方模型目录列表"', "刷新目录"], ["可用模型"]],
    [{ loading: true, hasFetched: false, models: [] }, ['aria-label="正在获取模型列表"'], ['aria-label="可用模型列表"', "尚未获取模型列表"]],
    [{ loading: true }, ['aria-busy="true"', 'data-pending="true"', 'aria-label="可用模型列表"', model.id, 'aria-selected="true"'],
      ['aria-label="正在获取模型列表"']],
    [{ loading: true, models: [] }, ["远端未返回可用模型"], ['aria-label="正在获取模型列表"']],
    [{ loading: true, models: [], total: 3 }, ["没有匹配的模型"], []],
  ])("renders pane state %#", (over, want, absent) => {
    const html = renderAvail(over);
    has(html, want, absent);
    if (over?.loading && over.models === undefined) expect(html).toMatch(/>1<\/span>/);
  });

  it("places failure alert below retained models and builds multi-purpose defaults", () => {
    const failed = renderAvail({ error: "目录读取失败" });
    has(failed, ["目录读取失败", "kulo-model-pane-footer", 'role="alert"', 'aria-label="可用模型列表"', model.id]);
    expect(failed.indexOf('role="alert"')).toBeGreaterThan(failed.indexOf('aria-label="可用模型列表"'));

    const tts = aml.buildManualModelConfig("gpt-4o-mini-tts", "tts", "openai-completions");
    const fish = aml.buildManualModelConfig("s3-pro-free", "tts", "openai-completions", "fish-audio");
    const live = aml.buildManualModelConfig("gemini-4-live", "live", "google-generative-ai", "google");
    const minicpm = aml.buildManualModelConfig("MiniCPM-o-5.5", "live", "openai-completions", "modelbest-cn");
    mo(tts, { purpose: "tts", protocolAdapter: "openai-speech" });
    mo(fish, { purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"] });
    mo(live, { purpose: "live", protocolAdapter: "gemini-live" });
    mo(minicpm, { purpose: "live", protocolAdapter: "minicpmo-realtime", voices: ["zh", "en"] });

    const added = ssr(
      <aml.AddedModelsPane
        compact={false} models={[{ id: "gpt-5", contextWindow: 256_000 }, tts, live]} total={3} availableModels={[]}
        api="openai-completions" expandedId={null} onExpandedChange={noop} search="" onSearch={noop} disabled={false}
        manualModelId="" onManualModelIdChange={noop} onAddManual={noop} onUpdate={noop} onRemove={noop}
        purposeFilter="all" onPurposeFilterChange={noop} />,
    );
    has(added, ["256K", "TTS", "Live"]);
  });
});

describe("per-model native tools", () => {
  const model: P.CustomModelConfig = { id: "search-capable", modalities: ["text", "image"], nativeTools: { webSearch: true } };
  const catalog = makeProviderModel({
    id: model.id, name: "Search capable", api: "openai-responses",
    contextWindow: 100_000, maxTokens: 8_000, supportedThinkingLevels: ["low", "high"], nativeTools: { webSearch: true },
  });
  const renderTools = (api: string, value = model, disabled = false, official = true) =>
    ssr(<aml.ModelNativeToolsFields model={value} api={api} disabled={disabled} officialSource={official} onUpdate={noop} />);
  const sw = (html: string) => html.match(/<input\b(?=[^>]*role="switch")[^>]*>/)?.[0] ?? "";

  it("keeps the provider input limit independent of the selected window through catalog and draft edits", () => {
    const row = { ...catalog, contextWindow: 1_000_000, maxInputTokens: 524_288 };
    const draft = aml.modelConfigFromCatalog(row, "openai-responses");
    eq(draft.maxInputTokens, 524_288);
    const updated = sh.toProviderModelItem({ ...draft, contextWindow: 512_000 });
    eq([updated.contextWindow, updated.maxInputTokens], [512_000, 524_288]);
    eq(sh.toProviderModelItem({ id: row.id }, undefined, row).maxInputTokens, 524_288);
  });
  it("gates native search by API/source, clones drafts, shows warning when saved", () => {
    for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]) {
      expect(aml.nativeSearchAvailable(api)).toBe(true);
    }
    for (const api of [undefined, "openai-completions", "google-generative-ai", "google-vertex", "bedrock-converse-stream", "unknown"]) {
      expect(aml.nativeSearchAvailable(api)).toBe(false);
    }
    expect(aml.nativeSearchAvailable("openai-responses", { officialSource: false })).toBe(false);
    expect(aml.nativeSearchAvailable("openai-completions", { officialSource: true, presetId: "openrouter" })).toBe(true);

    const draft = aml.modelConfigFromCatalog(catalog, "openai-responses");
    eq(draft.nativeTools, { webSearch: true });
    draft.nativeTools!.webSearch = false;
    eq(catalog.nativeTools, { webSearch: true });
    expect(aml.modelConfigFromCatalog(catalog, "openai-responses", { officialSource: false }).nativeTools).toBeUndefined();
    const sparseClaude = makeProviderModel({
      id: "claude-opus-5", api: "anthropic-messages", reasoning: true,
      supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
      thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    });
    eq(aml.modelConfigFromCatalog(sparseClaude, "anthropic-messages").thinkingLevels?.map((l) => l.id),
      ["off", "low", "medium", "high", "xhigh", "max"]);
    eq(sh.toProviderModelItem({ ...model, nativeTools: { webSearch: false } }, undefined, catalog).nativeTools, { webSearch: false });
    eq(sh.toProviderModelItem({ id: model.id }, undefined, catalog).nativeTools, { webSearch: true });

    const ok = renderTools("openai-responses");
    has(ok, ["原生工具", "联网搜索"], ["已验证"]);
    expect(sw(ok)).toContain('checked=""');
    expect(sw(ok)).not.toContain("disabled");
    expect(sw(renderTools("openai-responses", model, true))).toContain("disabled");

    for (const [api, note, official] of [
      ["openai-completions", "当前接口暂不支持原生联网搜索。", true],
      ["google-generative-ai", "当前接口不支持联网搜索与智能体工具同时使用。", true],
      ["google-vertex", "当前接口不支持联网搜索与智能体工具同时使用。", true],
      ["openai-responses", "第三方接口默认使用 Kulo 搜索工具", false],
    ] as const) {
      const on = renderTools(api, model, false, official);
      has(on, [note, 'role="alert"']);
      expect(sw(on)).toContain('checked=""');
      expect(sw(on)).not.toContain("disabled");
      const off = renderTools(api, { ...model, nativeTools: { webSearch: false } }, false, official);
      expect(sw(off)).toContain("disabled");
      has(off, ["kulo-item-description"], ['role="alert"']);
    }
  });
});

describe("provider connection table and credential scope", () => {
  const conn: ProviderConnectionItem = {
    id: "api-demo", name: "工作模型", protocol: "OpenAI Responses", modelCount: 3,
    authenticated: true, action: "编辑", disabled: false, onEdit: noop, onDelete: noop,
  };
  const renderTbl = (items: ProviderConnectionItem[], loading = false) =>
    ssr(<ProviderConnectionTable label="API 接入" emptyLabel="暂无 API 接入" items={items} loading={loading} />);

  it("renders grid columns, busy/empty/unknown-auth states, subscription refresh", () => {
    const html = renderTbl([conn, { ...conn, id: "api-other", name: "备用模型", authenticated: false, modelCount: 0 }]);
    expect(html).toMatch(/<table\b(?=[^>]*role="grid")(?=[^>]*aria-label="API 接入")/);
    expect(html.match(/role="columnheader"/g)).toHaveLength(4);
    expect(html.match(/role="rowheader"/g)).toHaveLength(2);
    has(html, [
      "连接", "模型数量", "状态", "操作", "OpenAI Responses", "3 个模型",
      "已认证", "未认证", 'aria-label="编辑工作模型"', 'aria-label="删除备用模型"',
    ], ['aria-selected="']);

    const busy = renderTbl([conn, { ...conn, id: "api-other", authenticated: false }], true);
    has(busy, ['aria-busy="true"', "已认证", "未认证"], ["读取认证状态"]);
    const btns = busy.match(/<button\b[^>]*>/g) ?? [];
    expect(btns).toHaveLength(4);
    expect(btns.every((b) => b.includes("disabled"))).toBe(true);

    has(renderTbl([], true), ["加载模型连接"], ["暂无 API 接入"]);
    has(renderTbl([]), ["暂无 API 接入"]);
    has(renderTbl([{ ...conn, modelCount: 0, catalogUnavailable: true }]), ["获取失败"], ["0 个模型"]);
    has(renderTbl([{ ...conn, modelCount: 0, catalogUnavailable: false }]), ["0 个模型"], ["获取失败"]);
    for (const l of [true, false]) has(renderTbl([{ ...conn, authenticated: null }], l), ["认证状态尚未读取"], ["未认证", "已认证"]);
    has(renderTbl([{ ...conn, name: "订阅账号", action: "刷新", pending: true, disabled: true }]),
      ['aria-label="刷新订阅账号"', 'aria-label="删除订阅账号"', 'data-pending="true"'], ['aria-label="编辑订阅账号"']);
  });

  it("binds credentials to draft ID and URL origin and rejects malformed URLs", () => {
    const d = (id: string, baseUrl: string) =>
      ({ id, provider: { id: "api-test", name: "Test", api: "openai-completions", baseUrl, models: [] } }) as Pick<P.ModelConfigurationDraft, "id" | "provider">;
    const orig = d("draft-a", "https://a.example/v1"), scope = modelCredentialScope(orig);
    eq([canUseModelCredential(scope, orig), canUseModelCredential(scope, d("draft-a", "https://a.example/v2"))], [true, true]);
    for (const bad of [d("draft-a", "https://b.example/v1"), d("draft-b", "https://a.example/v1"), d("draft-a", "http://a.example/v1")]) {
      expect(canUseModelCredential(scope, bad)).toBe(false);
    }
    expect(canUseModelCredential(undefined, orig)).toBe(false);
    for (const url of ["", "not-a-url", "file:///tmp/config", "https://user:pass@a.example/v1"]) {
      expect(modelCredentialScope(d("draft-a", url))).toBeUndefined();
    }
  });
});

describe("configured model selection, catalog cache, modalities, legacy model controls", () => {
  const baseModel: P.KuloSettingsView["blocks"]["model"]["value"] = {
    ...makeSettings().blocks.model.value,
    baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-responses", defaultModel: "stale-model", thinkingLevel: "high",
    gatewayModels: [{ id: "gateway-added" }], defaultProvider: "api-demo",
    customProviders: [{
      id: "api-demo", name: "Demo", api: "openai-responses", baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "added", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] }, { id: "added" }],
    }],
  };
  const catalog = ["kulo-gateway", "api-demo", "openai"].map((id) => makeProvider({
    id, name: id, builtin: id !== "api-demo", isGateway: id === "kulo-gateway", supportsOAuth: id === "openai",
    api: "openai-responses", models: [sh.toProviderModelItem({ id: "catalog-only" }), sh.toProviderModelItem({ id: "stale-model" })],
  }));
  const oauthSub = (over: Partial<P.ProviderCatalogItem> = {}) => ({ ...catalog[2]!, id: "openai-codex", authType: "oauth" as const, ...over });
  const noApis = { ...baseModel, gatewayDisabled: true, customProviders: [] };
  it("keeps each app's device, model set and effort independent, including legacy selections", () => {
    const app = (id: string, other: string): P.ExternalClientConnection => ({
      id, kind: "hermes", envId: id, verifiedAt: 1, updatedAt: 1,
      models: [{ id: "shared", name: "Opus" }, { id: other, name: "Opus", isDefault: true }],
    });
    const clients = { a: app("a", "one"), b: app("b", "two"), invalid: { ...app("invalid", "none"), verifiedAt: 0 } };
    const envs = ["a", "b"].map(id => ({ id, name: "Mac" }));
    const brain: P.MainBrainConfig = { provider: "acp:hermes", modelId: "shared", thinkingLevel: "high", posture: "federated_os" };
    const picker = (over: Partial<P.MainBrainConfig>) => chatModelPicker({ ...noApis, mainBrain: { ...brain, ...over } }, [], clients, envs, "member");
    const legacy = picker({});
    expect(legacy.selected).toBeUndefined();
    expect(legacy.changeThinking("low")).toBeNull();
    expect(legacy.changeModel("two")).toBeNull();
    eq(legacy.groups.map(g => g.models.map(m => m.id)), [["shared", "one"], ["shared", "two"]]);
    expect(new Set(legacy.groups.map(g => g.label)).size).toBe(2);
    expect(legacy.groups.every(g => g.label.startsWith("Hermes Agent · Mac"))).toBe(true);
    const aliased = chatModelPicker(noApis, [], { a: { ...clients.a, label: "工作账号" } }, envs, "member");
    eq(aliased.groups.map(g => [g.providerId, g.label]), [["client:a", "工作账号 · Mac"]]);
    const pinned = picker({ clientId: "b" });
    eq(pinned.providerId, "client:b");
    eq(pinned.changeModel("one"), null);
    eq(pinned.changeModel("two"), { mainBrain: { ...brain, clientId: "b", modelId: "two" } });
    eq(pinned.changeProvider("client:a"), { mainBrain: { provider: brain.provider, clientId: "a", modelId: "one", thinkingLevel: "high" } });
    eq(pinned.changeProvider("client:invalid"), null);
    eq(picker({ clientId: "missing" }).changeModel("shared"), null);
    eq(picker({ modelId: "one" }).changeThinking("low"), { mainBrain: { ...brain, modelId: "one", thinkingLevel: "low", clientId: "a" } });
  });

  it("distinguishes equally named providers and speech models without changing their keys", () => {
    const model = { ...noApis, customProviders: ["a", "b"].map(id => ({
      id, name: "Same", api: baseModel.apiMode, baseUrl: baseModel.baseUrl,
      models: ["v1", "v2"].map(id => ({ id, name: "Voice", purpose: "tts" as const })),
    })) };
    eq(sh.buildProviderModelGroups(model, []).map(g => g.label), ["Same · a", "Same · b"]);
    const speech = sh.buildConfiguredModelsForPurpose(model, [], "tts");
    eq(speech.map(m => m.selectionKey), ["a::v1", "a::v2", "b::v1", "b::v2"]);
    expect(new Set(speech.map(m => m.label)).size).toBe(4);
  });
  const groupIds = (groups: sh.ProviderModelGroup[]) => groups.map((g) => [g.providerId, g.models.map((m) => m.id)]);
  const renderSel = (
    groups: sh.ProviderModelGroup[], providerId: string, modelId: string,
    layout: "form" | "settings" | "compact" = "form", defaults = false,
  ) => ssr(
    <ModelSelectionFields
      groups={groups} providerId={providerId} modelId={modelId} thinkingLevel="high" defaults={defaults}
      layout={layout} onProviderChange={noop} onModelChange={noop} onThinkingChange={noop} />,
  );

  it("does not silently enable a gateway when adding a provider alongside a direct chat app", () => {
    const direct = { ...baseModel, defaultProvider: "", defaultModel: "", mainBrain: {
      clientId: "antigravity:local", provider: "acp:antigravity", modelId: "neon", thinkingLevel: "medium",
    } as const };
    const models = [{ id: "new" }];
    eq(reconcileDefault(direct, "api-new", models), { defaultProvider: "", defaultModel: "" });
    eq(reconcileDefault({ ...baseModel, mainBrain: direct.mainBrain }, "api-new", models),
      { defaultProvider: "api-demo", defaultModel: "stale-model" });
    mo(reconcileDefault({ ...direct, mainBrain: undefined }, "api-new", models),
      { defaultProvider: "api-new", defaultModel: "new" });
    eq(reconcileDefault(baseModel, "api-demo", models), { defaultProvider: "api-demo", defaultModel: "stale-model" });
  });

  it("keeps equal model IDs on different subscriptions separate and uses their connection names", () => {
    const a = oauthSub({ name: "个人" });
    const b = oauthSub({ id: "oauth-openai-codex-000000000000000000000001", oauthProviderId: a.id, name: "工作", oauthAccountLabel: "bob@example.com" });
    eq(sh.buildProviderModelGroups(noApis, [a, b]).map((g) => [g.providerId, g.label, g.accountLabel, g.models[0]?.id]),
      [[a.id, "个人", undefined, "catalog-only"], [b.id, "工作", "bob@example.com", "catalog-only"]]);
    expect(Object.hasOwn(sh.buildProviderModelGroups(noApis, [a])[0]!, "accountLabel")).toBe(false);
    eq(sh.subscriptionSubtitle(oauthSub({ name: "OpenAI Codex", oauthAccountLabel: "alice@example.com" })), "alice@example.com");
    eq(sh.subscriptionSubtitle(b), "OpenAI Codex · bob@example.com");
    eq(sh.subscriptionSubtitle(a), "OpenAI Codex");
    eq(sh.suggestConnectionName("OpenAI Codex", ["openai codex", "OpenAI Codex 2"]), "OpenAI Codex 3");
  });

  it("filters image outputs, deduplicates models, honors saved overrides", () => {
    const media = {
      ...baseModel,
      gatewayModels: [{ id: "gpt-image-2.6-flare" }, { id: "gateway-vision", modalities: ["text" as const, "image" as const] }],
      customProviders: [{ ...baseModel.customProviders![0]!, models: [{ id: "added" }, { id: "custom-render", purpose: "image" as const }] }],
    };
    const sub = oauthSub({
      modelCatalogSource: "remote",
      models: [
        sh.toProviderModelItem({ id: "gpt-image-2.5-sunburst" }),
        sh.toProviderModelItem({ id: "metadata-render", outputModalities: ["image"] }),
        sh.toProviderModelItem({ id: "subscription-vision", modalities: ["text", "image"] }),
      ],
    });
    const mGroups = sh.buildProviderModelGroups(media, [...catalog, sub]);
    eq(groupIds(mGroups), [["kulo-gateway", ["gateway-vision"]], ["api-demo", ["added"]], ["openai-codex", ["subscription-vision"]]]);
    expect(mGroups[0]!.models[0]!.vision).toBe(true);

    const groups = sh.buildProviderModelGroups(baseModel, catalog);
    eq(groupIds(groups), [["kulo-gateway", ["gateway-added"]], ["api-demo", ["added"]]]);
    expect(groups[1]?.models[0]?.thinkingLevels?.[0]?.label).toBe("仔细思考");
    expect(sh.clampModelEffort("high", groups[1]!.models[0]!)).toBe("careful");

    const empty = { ...baseModel, gatewayDisabled: true, customProviders: [{ ...baseModel.customProviders![0]!, models: [] }] };
    eq(sh.buildProviderModelGroups(empty, catalog), [{ providerId: "api-demo", label: "Demo", models: [] }]);
    eq(sh.buildProviderModelGroups({ ...empty, customProviders: [], defaultModel: "", defaultProvider: "" }, catalog), []);

    const four = { ...sh.toProviderModelItem({ id: "added" }), supportedThinkingLevels: ["off", "minimal", "high", "xhigh"] };
    const cat = (m: typeof four) => [{ ...catalog[1]!, models: [m] }];
    const legacy = { ...baseModel, customProviders: [{ ...baseModel.customProviders![0]!, models: [{ id: "added" }] }] };
    eq(sh.buildProviderModelGroups(baseModel, cat(four))[1]?.models[0]?.supportedThinkingLevels, ["careful"]);
    eq(sh.buildProviderModelGroups(legacy, cat(four))[1]?.models[0]?.supportedThinkingLevels, ["off", "minimal", "high", "xhigh"]);
    expect(sh.buildProviderModelGroups(legacy, cat({ ...four, reasoning: false, supportedThinkingLevels: ["off"] }))[1]?.models[0]?.reasoning).toBe(false);
  });

  it("handles OAuth catalog modes, default provider resolution, SelectionFields", () => {
    const sub = oauthSub(), subIds = sub.models.map((m) => m.id);
    const manual = { ...noApis, subscriptionModels: { "openai-codex": [{ id: "manually-added" }] } };
    for (const [mv, over, want] of [
      [noApis, {}, subIds], [noApis, { authenticated: false }, undefined],
      [noApis, { modelCatalogSource: "preset", supportsModelDiscovery: false }, subIds],
      [noApis, { modelCatalogSource: "preset", supportsModelDiscovery: true }, undefined],
      [noApis, { modelCatalogSource: "preset", supportsModelDiscovery: false, authenticated: false }, undefined],
      [manual, { modelCatalogSource: "preset", supportsModelDiscovery: false }, ["manually-added", ...subIds]],
      [manual, { modelCatalogSource: "preset", supportsModelDiscovery: false, models: [], configuredModels: [] }, undefined],
      [noApis, { modelCatalogSource: "preset" }, undefined], [noApis, { modelCatalogSource: "remote" }, subIds],
      [noApis, { modelCatalogSource: "configured" }, subIds], [manual, { modelCatalogSource: "preset" }, ["manually-added"]],
      [manual, { modelCatalogSource: "remote" }, ["manually-added", ...subIds]],
      [manual, { modelCatalogSource: "preset", authenticated: false }, undefined],
      [manual, { modelCatalogSource: "preset", configuredModels: [] }, undefined],
    ] as Array<[typeof noApis, Partial<P.ProviderCatalogItem>, string[] | undefined]>) {
      eq(sh.buildProviderModelGroups(mv, [oauthSub(over)])[0]?.models.map((m) => m.id), want);
    }

    for (const [over, want] of [
      [{ defaultProvider: undefined, defaultModel: "" }, ""], [{ defaultProvider: "", defaultModel: "" }, ""],
      [{ defaultProvider: undefined, gatewayDisabled: true }, ""], [{ defaultProvider: undefined }, "kulo-gateway"],
    ] as const) expect(sh.selectedDefaultProvider({ ...baseModel, ...over })).toBe(want);

    for (const layout of ["form", "settings", "compact"] as const) {
      has(renderSel([], "", "", layout, true), ['aria-label="默认供应商"', 'aria-label="默认模型"', 'aria-label="默认思考强度"', "未选择"],
        ['role="radio', "gpt-4o", "中等"]);
    }

    const longProv = "Long provider connection with a regional endpoint", longId = "model-with-a-long-configured-id-and-version-2026-11-17";
    has(renderSel([{ providerId: "api-long", label: longProv, models: [sh.toProviderModelItem({ id: longId, reasoning: true })] }], "api-long", longId, "compact"),
      [longProv, `title="${longId}"`, `value="${longId}"`, 'aria-label="模型"']);
    has(renderSel([], "kulo-gateway", "legacy-model"), ["兼容网关", "legacy-model（未添加）"], ['data-key="legacy-model"']);
  });

  const provider = makeProvider({
    id: "api-demo", name: "Demo", builtin: false, supportsOAuth: false,
    api: "openai-responses", models: [sh.toProviderModelItem({ id: "demo-chat" })],
  });
  const cacheSettings = makeSettings({ blocks: { model: { value: { ...baseModel, gatewayDisabled: true, defaultModel: "demo-chat" } } } });
  const res = (...providers: P.ProviderCatalogItem[]) => ({ providers });

  it("preloads catalog cache once, ignores non-catalog changes, updates immediately", async () => {
    const p1 = deferred<{ providers: P.ProviderCatalogItem[] }>(), load = vi.fn().mockReturnValue(p1.promise);
    const cache = new ProviderCatalogCache(load), preload = cache.ensure();
    expect(cache.configure(cacheSettings)).toBe(preload);
    p1.resolve(res(provider));
    await preload;
    const ready = cache.getSnapshot();
    cache.subscribe(vi.fn())();
    await cache.configure(structuredClone(cacheSettings));
    await cache.ensure();
    expect(load).toHaveBeenCalledOnce();
    expect(cache.getSnapshot()).toBe(ready);

    const next = structuredClone(cacheSettings);
    next.globalRevision++;
    next.blocks.model.revision++;
    next.blocks.model.value.thinkingLevel = "low";
    next.blocks.model.value.compaction = { enabled: true, reserveTokens: 8192, keepRecentTokens: 16000, backgroundTokens: 16000 };
    expect(providerCatalogSettingsKey(next)).toBe(providerCatalogSettingsKey(cacheSettings));
    await cache.configure(next);
    expect(load).toHaveBeenCalledOnce();

    const sub = { ...provider, id: "openai-codex", builtin: true, authType: "oauth" as const };
    cache.updateProvider(sub);
    eq(cache.getSnapshot().providers, [provider, sub]);
    cache.updateProvider({ ...provider, models: [] });
    eq(cache.getSnapshot().providers[0]!.models, []);
    cache.updateProvider(null, provider.id);
    eq(cache.getSnapshot().providers, [sub]);
  });

  it.each([
    ["endpoint", (s: P.KuloSettingsView) => { s.blocks.model.value.customProviders![0]!.baseUrl = "https://other.example.test/v1"; }],
    ["models", (s: P.KuloSettingsView) => { s.blocks.model.value.customProviders![0]!.models.push({ id: "new-chat" }); }],
    ["selection", (s: P.KuloSettingsView) => { s.blocks.model.value.defaultModel = "new-chat"; }],
    ["context", (s: P.KuloSettingsView) => { s.blocks.model.value.contextWindow = 128000; }],
    ["roles", (s: P.KuloSettingsView) => {
      s.blocks.roles.value.worker = { id: "worker", label: "W", whenToUse: "", prompt: "", readOnly: false, provider: "api-demo", modelId: "new-chat" };
    }],
    ["gateway key", (s: P.KuloSettingsView) => { s.blocks.model.hasApiKey = true; }],
  ])("refreshes catalog after a %s change", async (_name, mutate) => {
    const load = vi.fn().mockResolvedValue(res(provider)), cache = new ProviderCatalogCache(load);
    await cache.configure(cacheSettings);
    const next = structuredClone(cacheSettings);
    mutate(next);
    await cache.configure(next);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("prevents stale catalog overwrites, retains on error/retry, isolates scopes", async () => {
    const stale = deferred<{ providers: P.ProviderCatalogItem[] }>();
    const current = { ...provider, authenticated: false, authType: undefined };
    const load = vi.fn().mockResolvedValueOnce(res(provider)).mockReturnValueOnce(stale.promise).mockResolvedValueOnce(res(current));
    const cache = new ProviderCatalogCache(load);
    await cache.ensure();
    const seen: boolean[] = [];
    cache.subscribe(() => seen.push(cache.getSnapshot().providers[0]!.authenticated));
    const refresh = cache.refresh();
    await Promise.resolve();
    cache.updateProvider(current);
    seen.length = 0;
    stale.resolve(res(provider));
    await refresh;
    expect(seen.every((a) => !a)).toBe(true);
    eq(cache.getSnapshot().providers, [current]);
    expect(load).toHaveBeenCalledTimes(3);

    const err = new Error("Catalog unavailable");
    const errCache = new ProviderCatalogCache(
      vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce(res(provider)).mockRejectedValueOnce(err).mockResolvedValueOnce(res()),
    );
    await errCache.ensure();
    mo(errCache.getSnapshot(), { loaded: false, error: err });
    await errCache.refresh();
    await errCache.refresh();
    mo(errCache.getSnapshot(), { providers: [provider], loaded: true, error: err });
    await errCache.refresh();
    mo(errCache.getSnapshot(), { providers: [], loaded: true, error: null });

    const scopeStale = deferred<{ providers: P.ProviderCatalogItem[] }>();
    const presetA = [{ id: "preset-from-hub-A", name: "Preset A", api: "openai-completions" as const, baseUrl: "https://api.a.example/v1" }];
    const scoped = new ProviderCatalogCache(
      vi.fn()
        .mockResolvedValueOnce({ ...res(provider), presets: presetA })
        .mockReturnValueOnce(scopeStale.promise)
        .mockResolvedValueOnce(res()),
    );
    scoped.setScope("first-hub");
    await scoped.ensure();
    eq(scoped.getSnapshot().presets, presetA);
    const r = scoped.refresh();
    await Promise.resolve();
    scoped.setScope("second-hub");
    mo(scoped.getSnapshot(), { providers: [], presets: undefined, loaded: false });
    scopeStale.resolve(res(provider));
    await r;
    mo(scoped.getSnapshot(), { providers: [], presets: undefined, loaded: true });
  });

  it("normalizes modalities without aliasing and resolves custom/legacy thinking", () => {
    const five = makeProviderModel({
      id: "five", reasoning: false, modalities: ["text", "image", "audio", "video", "pdf"], supportedThinkingLevels: ["off"],
    });
    const restored = sh.getModelModalities({}, five);
    eq(restored, ["text", "image", "audio", "video", "pdf"]);
    restored.pop();
    expect(five.modalities).toContain("pdf");
    for (const [got, want] of [
      [sh.getModelModalities({}), ["text"]], [sh.getModelModalities({ vision: true }, five), ["text", "image"]],
      [sh.getModelModalities({ vision: false }, five), ["text"]], [sh.getModelModalities({ modalities: [], vision: true }, five), ["text"]],
    ] as const) eq(got, want);
    mo(sh.toProviderModelItem({ id: "unknown" }), { modalities: ["text"], vision: false });
    mo(sh.toProviderModelItem({ id: "five", modalities: [...five.modalities], vision: false }, undefined, { ...five, modalities: ["text"] }),
      { modalities: five.modalities, vision: true });
    mo(sh.toProviderModelItem({ id: "five", modalities: ["audio", "pdf"], vision: true }, undefined, five),
      { modalities: ["audio", "pdf"], vision: false });

    const defaults = sh.defaultModelThinkingLevels("openai-responses");
    eq(defaults.map((l) => l.id), ["off", "low", "medium", "high", "xhigh"]);
    const saved = [...defaults, { id: "custom-deep", label: "深入推理", value: "max" }, { id: "custom-fast", label: "快速回答", value: "minimal" }];
    eq(sh.getModelThinkingLevels({ thinkingLevels: saved }, "openai-responses"), saved);
    const m = sh.toProviderModelItem({ id: "model", reasoning: true, thinkingLevels: saved });
    eq(sh.modelEffortOptions(m).at(-2), { value: "custom-deep", label: "深入推理" });
    expect(sh.clampModelEffort("custom-deep", m)).toBe("custom-deep");
    expect(sh.clampModelEffort("medium", { ...m, thinkingLevels: [{ id: "off", label: "关闭", value: "off" }] })).toBe("off");
    for (const protoKey of ["toString", "constructor", "valueOf", "__proto__"]) {
      expect(sh.shortApiLabel(protoKey)).toBe(protoKey);
      expect(sh.settingsBuiltinLabel(protoKey)).toBe(protoKey);
      expect(externalServiceTierLabel(protoKey, (zh) => zh)).toBe(protoKey);
    }
    eq(sh.modelEffortOptions(sh.toProviderModelItem({ id: "r", reasoning: true })),
      [{ value: "off", label: "关闭" }, { value: "low", label: "低" }, { value: "medium", label: "中" }, { value: "high", label: "高" }]);
    eq(sh.modelEffortOptions(sh.toProviderModelItem({ id: "n", reasoning: false })), [{ value: "off", label: "关闭" }]);
    eq(sh.modelEffortOptions({ ...m, thinkingEnabled: false }), [{ value: "off", label: "关闭" }]);
    eq(sh.getModelThinkingLevels({ thinkingLevelMap: { low: "minimal", high: "max", medium: null } }, "openai-responses"),
      [{ id: "off", label: "off", value: "off" }, { id: "low", label: "low", value: "minimal" }, { id: "high", label: "high", value: "max" }]);
    eq(sh.defaultModelThinkingLevels("google-generative-ai").at(-1), { id: "xhigh", label: "xhigh", value: "xhigh" });
    eq(sh.allowedWireEfforts("google-generative-ai").map((o) => o.value), ["minimal", "low", "medium", "high", "xhigh"]);
    eq([sh.normalizeWireForApi("xhigh", "google-vertex"), sh.normalizeWireForApi("max", "google-vertex")], ["xhigh", "high"]);
    eq(sh.getModelThinkingLevels({ thinkingLevelMap: { off: null, high: "high" } }, "google-generative-ai"), [{ id: "high", label: "high", value: "high" }]);
    eq(sh.getModelThinkingLevels({ thinkingLevelMap: { off: null } }, "google-generative-ai").map((l) => l.id), ["low", "medium", "high", "xhigh"]);
    eq(sh.buildProviderModelGroups(noApis, []), []);
    mo(sh.buildProviderModelGroups(baseModel, [])[1]!.models[0]!,
      { thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }], supportedThinkingLevels: ["careful"] });
  });

  const renderBg = (backgroundModel: P.AssistantBackgroundModelStatus, localHost = true) => ssr(
    <ManagedModelControls view={{ backgroundModel, localHost }} disabled={false} onChange={noop} />,
  );

  it("does not expose legacy management on unconfigured or provider-backed installs", () => {
    expect(renderBg({ mode: "off", running: false, revision: 1 })).toBe("");
    expect(renderBg({ mode: "kulo-provider", providerId: "api-removed", modelId: "old-mini", running: false, revision: 3 })).toBe("");
  });

  it.each<readonly [string, P.AssistantBackgroundModelStatus, boolean, string[], string[]]>([
    ["local managed running", { mode: "local-managed", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: true, revision: 4 }, true,
      ["本机托管（oMLX）", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "运行中"], ["停止", "重试启动", "恢复", "暂停", "切回默认"]],
    ["host managed stopped", { mode: "local-managed", engine: "ollama", modelId: "qwen3:4b", running: false, error: "ollama 进程已退出", revision: 5 }, false,
      ["主机托管（Ollama）", "未运行", "重试启动", "ollama 进程已退出"], ["停止", "暂停", "恢复"]],
  ])("renders managed model %s", (_n, status, localHost, want, absent) => has(renderBg(status, localHost), want, absent));

  it("offers only deployment cancellation while a job is running", () => {
    const html = renderBg({
      mode: "off", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: false, revision: 6,
      job: { id: "amb-1", operation: "deploy", status: "running", progress: "正在拉起 omlx 并加载 mlx-community/Qwen3-4B-Instruct-2507-4bit…", updatedAt: Date.now() },
    });
    has(html, ["正在拉起 omlx", "取消部署"], ["停止", "暂停", "恢复", "重试启动"]);
    expect(html).toMatch(/<button\b(?![^>]*disabled)[^>]*>取消部署<\/button>/);
  });

  it("separates Kulo from external member clients and keeps legacy settings readable", () => {
    const clients: Record<string, P.ExternalClientConnection> = {
      "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, updatedAt: 1, models: [{ id: "codex-1", name: "Codex 1" }] },
      "claude-code:local": {
        id: "claude-code:local", kind: "claude-code", envId: "local", verifiedAt: 1, updatedAt: 1,
        models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", efforts: ["adaptive", "low", "medium", "high"], effortCapability: "supported", isDefault: true }],
      },
      "hermes:local": {
        id: "hermes:local", kind: "hermes", envId: "local", verifiedAt: 1, updatedAt: 1,
        models: [{ id: "hermes-4", name: "Hermes 4" }],
      },
      "openclaw:local": {
        id: "openclaw:local", kind: "openclaw", envId: "local", verifiedAt: 1, updatedAt: 1,
        models: [{ id: "claw-default", name: "Claw Default", isDefault: true }],
      },
      "dsh:local": { id: "dsh:local", kind: "dsh", envId: "local", verifiedAt: 1, updatedAt: 1, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] },
      "opencode:local": { id: "opencode:local", kind: "opencode", envId: "local", verifiedAt: 1, updatedAt: 1, models: [{ id: "oc-1", name: "OC 1" }] },
      "acp:local:kimi": { id: "acp:local:kimi", kind: "acp", agentRef: "kimi", label: "Kimi", envId: "local", verifiedAt: 1, updatedAt: 1, models: [{ id: "kimi-k2", name: "Kimi K2" }] },
    };

    eq([...MAIN_BRAIN_SUPPORTED_KINDS], ["antigravity", "pi"]);
    eq(MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID, "acp:antigravity");
    eq(MAIN_BRAIN_ANTIGRAVITY_LABEL, "Antigravity");
    expect(buildAntigravityMainBrainGroup(clients)).toBeUndefined();
    mo(buildAntigravityMainBrainGroup(undefined, { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" }), {
      providerId: "acp:antigravity", label: "Antigravity", models: [],
    });

    const groups = buildMainBrainProviderGroups(clients);
    eq(groups, []);
    const members = chatModelPicker(noApis, [], clients, [], "member");
    eq(members.groups.map(g => g.providerId), ["client:claude-code:local", "client:hermes:local", "client:openclaw:local",
      "client:dsh:local", "client:opencode:local", "client:acp:local:kimi"]);
    expect(members.changeProvider("client:dsh:local")).toMatchObject({ mainBrain: { provider: "acp:dsh", clientId: "dsh:local" } });

    const withDisconnected = withMainBrainProviderGroup([], undefined, { provider: "acp:hermes", modelId: "hermes-4", thinkingLevel: "high", posture: "federated_os" });
    eq(withDisconnected, []);

    const keylessModel: P.PublicModelGatewayConfig = {
      ...noApis, defaultProvider: "", defaultModel: "", thinkingLevel: "off",
    };
    const allGroups = withMainBrainProviderGroup([], clients, keylessModel.mainBrain);
    const toHermes = buildMainProviderChangePatch(keylessModel, "acp:hermes", allGroups, clients);
    eq(toHermes, null);

    const hermesActive: P.PublicModelGatewayConfig = {
      ...keylessModel, mainBrain: { provider: "acp:hermes", modelId: "hermes-4", thinkingLevel: "medium", posture: "federated_os" },
    };
    eq(resolveActiveMainModelSelection(hermesActive), {
      providerId: "acp:hermes", modelId: "hermes-4", thinkingLevel: "medium", isMainBrain: true,
    });
    const legacy = chatModelPicker(hermesActive, [], clients);
    eq(legacy.missing, "请重新选择模型");
    eq(legacy.changeProvider("client:hermes:local"), null);
    eq(legacy.changeThinking("high"), null);
    eq(buildMainModelChangePatch(hermesActive, "hermes-4", allGroups), null);
    has(renderSel(members.groups, "client:hermes:local", "hermes-4", "settings"), [
      "Hermes Agent", 'value="Hermes 4"', 'title="hermes-4"', "Claude Code", "DeepSeek Harness", "OpenClaw", "OpenCode", "Kimi",
    ], ["Antigravity", "Codex"]);

    const keylessSettings = makeSettings({
      externalClients: clients,
      blocks: { model: { value: hermesActive, hasApiKey: false } },
    });
    has(ssr(<ModelsModule settings={keylessSettings} onSettingsUpdated={noop} />), [
      "Hermes Agent", "加载模型连接", "加载订阅连接…",
    ], ["Antigravity", "默认模型", 'value="Hermes 4"']);
  });
});
