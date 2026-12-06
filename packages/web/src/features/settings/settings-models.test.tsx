import { describe, expect, it, vi } from "vitest";
import type {
  AssistantBackgroundModelStatus, CustomModelConfig, KuloSettingsView, ModelConfigurationDraft, ProviderCatalogItem,
  ProviderModelItem, } from "@kulo/protocol";
import { makeProvider, makeProviderModel, makeSettings, noop } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { expectContains, expectLacks, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { AddedModelsPane, AvailableModelsPane, ModelNativeToolsFields, buildManualModelConfig, modelConfigFromCatalog,
  nativeSearchAvailable, } from "./api-model-list";
import { BackgroundModelSection } from "./background-model-section";
import { canUseModelCredential, modelCredentialScope } from "./model-configuration-card";
import { ModelSelectionFields } from "./model-selection-fields";
import { ProviderConnectionTable, type ProviderConnectionItem } from "./models-module";
import { ProviderCatalogCache, providerCatalogSettingsKey } from "./provider-catalog";
import { allowedWireEfforts, buildProviderModelGroups as buildGroups, clampModelEffort, defaultModelThinkingLevels,
  getModelModalities, getModelThinkingLevels, modelEffortOptions, normalizeWireForApi, selectedDefaultProvider,
  toProviderModelItem, type ProviderModelGroup, } from "./settings-helpers";

describe("available and added models panes", () => {
  const model = toProviderModelItem({ id: "refresh-retained-model" });
  const renderAvail = (over: Partial<{
      loading: boolean;
      hasFetched: boolean;
      models: ProviderModelItem[];
      total: number;
      error: string;
      officialCatalog: boolean;
    }> = {},) => {
    const models = over.models ?? [model];
    return ssr(<AvailableModelsPane compact={false} models={models} total={over.total ?? models.length}
        selectedKeys={new Set([model.id])} loading={over.loading ?? false} hasFetched={over.hasFetched ?? true}
        error={over.error} officialCatalog={over.officialCatalog ?? false} search="" onSearch={noop} disabled={false}
        onDiscover={noop} onSelectionChange={noop} />,);
  };

  it.each<readonly [Parameters<typeof renderAvail>[0], string[], string[]]>([
    [{ officialCatalog: true }, ['aria-label="官方模型目录"', 'aria-label="官方模型目录列表"', "刷新目录"], ["可用模型"]],
    [{ loading: true, hasFetched: false, models: [] }, ['aria-label="正在获取模型列表"'], ['aria-label="可用模型列表"', "尚未获取模型列表"]], [
      { loading: true },
      ['aria-busy="true"', 'data-pending="true"', 'aria-label="可用模型列表"', model.id, 'aria-selected="true"'],
      ['aria-label="正在获取模型列表"'],], [{ loading: true, models: [] }, ["远端未返回可用模型"], ['aria-label="正在获取模型列表"']],
    [{ loading: true, models: [], total: 3 }, ["没有匹配的模型"], []],])("renders pane state %#", (over, want, absent) => {
    const html = renderAvail(over);
    expectContains(html, ...want);
    expectLacks(html, ...absent);
    if (over?.loading && over.models === undefined) expect(html).toMatch(/>1<\/span>/);
  });

  it("places refresh failure alerts in footer below retained models and builds multi-purpose defaults", () => {
    const failed = renderAvail({ error: "目录读取失败" });
    expectContains(failed, "目录读取失败", "kulo-model-pane-footer", 'role="alert"', 'aria-label="可用模型列表"', model.id);
    expect(failed.indexOf('role="alert"')).toBeGreaterThan(failed.indexOf('aria-label="可用模型列表"'));

    const tts = buildManualModelConfig("gpt-4o-mini-tts", "tts", "openai-completions");
    const fish = buildManualModelConfig("s3-pro-free", "tts", "openai-completions", "fish-audio");
    const live = buildManualModelConfig("gemini-4-live", "live", "google-generative-ai", "google");
    expect(tts).toMatchObject({ purpose: "tts", protocolAdapter: "openai-speech" });
    expect(fish).toMatchObject({ purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"] });
    expect(live).toMatchObject({ purpose: "live", protocolAdapter: "gemini-live" });

    const added = ssr(<AddedModelsPane compact={false} models={[{ id: "gpt-5", contextWindow: 256_000 }, tts, live]}
        total={3} availableModels={[]} api="openai-completions" expandedId={null} onExpandedChange={noop} search=""
        onSearch={noop} disabled={false} manualModelId="" onManualModelIdChange={noop} onAddManual={noop} onUpdate={noop}
        onRemove={noop} purposeFilter="all" onPurposeFilterChange={noop} />,);
    expectContains(added, "256K", "TTS", "Live");
  });
});

describe("per-model native tools", () => {
  const model: CustomModelConfig = { id: "search-capable", modalities: ["text", "image"], nativeTools: { webSearch: true } };
  const catalog = makeProviderModel({ id: model.id, name: "Search capable", api: "openai-responses",
    contextWindow: 100_000, maxTokens: 8_000, supportedThinkingLevels: ["low", "high"], nativeTools: { webSearch: true }, });
  const renderTools = (api: string, value = model, disabled = false, official = true) =>
    ssr(<ModelNativeToolsFields model={value} api={api} disabled={disabled} officialSource={official} onUpdate={noop} />);
  const sw = (html: string) => html.match(/<input\b(?=[^>]*role="switch")[^>]*>/)?.[0] ?? "";

  it("gates native search by API/source, clones drafts, and shows warning only when saved true", () => {
    for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]) {
      expect(nativeSearchAvailable(api)).toBe(true);
    }
    for (const api of [undefined, "openai-completions", "google-generative-ai", "google-vertex", "bedrock-converse-stream", "unknown"]) {
      expect(nativeSearchAvailable(api)).toBe(false);
    }
    expect(nativeSearchAvailable("openai-responses", { officialSource: false })).toBe(false);
    expect(nativeSearchAvailable("openai-completions", { officialSource: true, presetId: "openrouter" })).toBe(true);

    const draft = modelConfigFromCatalog(catalog, "openai-responses");
    expect(draft.nativeTools).toEqual({ webSearch: true });
    draft.nativeTools!.webSearch = false;
    expect(catalog.nativeTools).toEqual({ webSearch: true });
    expect(modelConfigFromCatalog(catalog, "openai-responses", { officialSource: false }).nativeTools).toBeUndefined();
    expect(toProviderModelItem({ ...model, nativeTools: { webSearch: false } }, undefined, catalog).nativeTools)
      .toEqual({ webSearch: false });
    expect(toProviderModelItem({ id: model.id }, undefined, catalog).nativeTools).toEqual({ webSearch: true });

    const ok = renderTools("openai-responses");
    expectContains(ok, "原生工具", "联网搜索");
    expectLacks(ok, "已验证");
    expect(sw(ok)).toContain('checked=""');
    expectLacks(sw(ok), "disabled");
    expect(sw(renderTools("openai-responses", model, true))).toContain("disabled");

    for (const [api, note, official] of [["openai-completions", "当前接口暂不支持原生联网搜索。", true],
      ["google-generative-ai", "当前接口不支持联网搜索与智能体工具同时使用。", true], ["google-vertex", "当前接口不支持联网搜索与智能体工具同时使用。", true],
      ["openai-responses", "第三方接口默认使用 Kulo 搜索工具", false],] as const) {
      const on = renderTools(api, model, false, official);
      expectContains(on, note, 'role="alert"');
      expect(sw(on)).toContain('checked=""');
      expectLacks(sw(on), "disabled");
      const off = renderTools(api, { ...model, nativeTools: { webSearch: false } }, false, official);
      expect(sw(off)).toContain("disabled");
      expectContains(off, "kulo-item-description");
      expectLacks(off, 'role="alert"');
    }
  });
});

describe("provider connection table and credential scope", () => {
  const conn: ProviderConnectionItem = { id: "api-demo", name: "工作模型", protocol: "OpenAI Responses", modelCount: 3,
    authenticated: true, action: "编辑", disabled: false, onEdit: noop, onDelete: noop,
  };
  const renderTbl = (items: ProviderConnectionItem[], loading = false) =>
    ssr(<ProviderConnectionTable label="API 接入" emptyLabel="暂无 API 接入" items={items} loading={loading} />);

  it("renders grid columns, busy/empty/unknown-auth states, and subscription refresh", () => {
    const html = renderTbl([conn, { ...conn, id: "api-other", name: "备用模型", authenticated: false, modelCount: 0 }]);
    expect(html).toMatch(/<table\b(?=[^>]*role="grid")(?=[^>]*aria-label="API 接入")/);
    expect(html.match(/role="columnheader"/g)).toHaveLength(4);
    expect(html.match(/role="rowheader"/g)).toHaveLength(2);
    expectContains(html, "连接", "模型数量", "状态", "操作", "OpenAI Responses", "3 个模型",
      "已认证", "未认证", 'aria-label="编辑工作模型"', 'aria-label="删除备用模型"',);
    expectLacks(html, 'aria-selected="');

    const busy = renderTbl([conn, { ...conn, id: "api-other", authenticated: false }], true);
    expectContains(busy, 'aria-busy="true"', "已认证", "未认证");
    expectLacks(busy, "读取认证状态");
    const btns = busy.match(/<button\b[^>]*>/g) ?? [];
    expect(btns).toHaveLength(4);
    expect(btns.every((b) => b.includes("disabled"))).toBe(true);

    expectContains(renderTbl([], true), "加载模型连接");
    expectLacks(renderTbl([], true), "暂无 API 接入");
    expectContains(renderTbl([]), "暂无 API 接入");
    for (const l of [true, false]) {
      const unk = renderTbl([{ ...conn, authenticated: null }], l);
      expectContains(unk, "认证状态尚未读取");
      expectLacks(unk, "未认证", "已认证");
    }
    const sub = renderTbl([{ ...conn, name: "订阅账号", action: "刷新", pending: true, disabled: true }]);
    expectContains(sub, 'aria-label="刷新订阅账号"', 'aria-label="删除订阅账号"', 'data-pending="true"');
    expectLacks(sub, 'aria-label="编辑订阅账号"');
  });

  it("binds credentials to draft ID and URL origin and rejects malformed URLs", () => {
    const d = (id: string, baseUrl: string) =>
      ({ id, provider: { id: "api-test", name: "Test", api: "openai-completions", baseUrl, models: [] }}) as Pick<ModelConfigurationDraft, "id" | "provider">;
    const orig = d("draft-a", "https://a.example/v1");
    const scope = modelCredentialScope(orig);
    expect([canUseModelCredential(scope, orig), canUseModelCredential(scope, d("draft-a", "https://a.example/v2"))])
      .toEqual([true, true]);
    for (const bad of [
      d("draft-a", "https://b.example/v1"),
      d("draft-b", "https://a.example/v1"),
      d("draft-a", "http://a.example/v1"),
    ]) expect(canUseModelCredential(scope, bad)).toBe(false);
    expect(canUseModelCredential(undefined, orig)).toBe(false);
    for (const url of ["", "not-a-url", "file:///tmp/config", "https://user:pass@a.example/v1"]) {
      expect(modelCredentialScope(d("draft-a", url))).toBeUndefined();
    }
  });
});

describe("configured model selection, catalog cache, modalities, and background model", () => {
  const baseModel: KuloSettingsView["blocks"]["model"]["value"] = { ...makeSettings().blocks.model.value,
    baseUrl: "http://127.0.0.1:9/v1",
    apiMode: "openai-responses", defaultModel: "stale-model", thinkingLevel: "high",
    gatewayModels: [{ id: "gateway-added" }], defaultProvider: "api-demo", customProviders: [{ id: "api-demo",
      name: "Demo", api: "openai-responses",
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "added", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] }, { id: "added" }], }],
  };
  const catalog = ["kulo-gateway", "api-demo", "openai"].map((id) => makeProvider({ id, name: id,
      builtin: id !== "api-demo", isGateway: id === "kulo-gateway", supportsOAuth: id === "openai",
      api: "openai-responses",
      models: [toProviderModelItem({ id: "catalog-only" }), toProviderModelItem({ id: "stale-model" })], }),);
  const oauthSub = (over: Partial<ProviderCatalogItem> = {}) =>
    ({ ...catalog[2]!, id: "openai-codex", authType: "oauth" as const, ...over });
  const noApis = { ...baseModel, gatewayDisabled: true, customProviders: [] };
  const groupIds = (groups: ProviderModelGroup[]) => groups.map((g) => [g.providerId, g.models.map((m) => m.id)]);
  const renderSel = (groups: ProviderModelGroup[], providerId: string, modelId: string,
    layout: "form" | "settings" | "compact" = "form", defaults = false,) => ssr(<ModelSelectionFields groups={groups}
        providerId={providerId}
        modelId={modelId}
        thinkingLevel="high"
        defaults={defaults}
        layout={layout}
        onProviderChange={noop}
        onModelChange={noop}
        onThinkingChange={noop}
      />,
    );

  it("filters image outputs, deduplicates custom models, keeps empty lists, and honors saved overrides", () => {
    const media = {
      ...baseModel,
      gatewayModels: [{ id: "gpt-image-2.6-flare" }, { id: "gateway-vision", modalities: ["text" as const, "image" as const] }],
      customProviders: [{
        ...baseModel.customProviders![0]!,
        models: [{ id: "added" }, { id: "custom-render", purpose: "image" as const }],
      }],
    };
    const sub = oauthSub({
      modelCatalogSource: "remote",
      models: [
        toProviderModelItem({ id: "gpt-image-2.5-sunburst" }),
        toProviderModelItem({ id: "metadata-render", outputModalities: ["image"] }),
        toProviderModelItem({ id: "subscription-vision", modalities: ["text", "image"] }),
      ],
    });
    const mGroups = buildGroups(media, [...catalog, sub]);
    expect(groupIds(mGroups))
      .toEqual([["kulo-gateway", ["gateway-vision"]], ["api-demo", ["added"]], ["openai-codex", ["subscription-vision"]]]);
    expect(mGroups[0]!.models[0]!.vision).toBe(true);

    const groups = buildGroups(baseModel, catalog);
    expect(groupIds(groups)).toEqual([["kulo-gateway", ["gateway-added"]], ["api-demo", ["added"]]]);
    expect(groups[1]?.models[0]?.thinkingLevels?.[0]?.label).toBe("仔细思考");
    expect(clampModelEffort("high", groups[1]!.models[0]!)).toBe("careful");

    const empty = { ...baseModel, gatewayDisabled: true, customProviders: [{ ...baseModel.customProviders![0]!, models: [] }] };
    expect(buildGroups(empty, catalog)).toEqual([{ providerId: "api-demo", label: "Demo", models: [] }]);
    expect(buildGroups({ ...empty, customProviders: [], defaultModel: "", defaultProvider: "" }, catalog)).toEqual([]);

    const four = { ...toProviderModelItem({ id: "added" }), supportedThinkingLevels: ["off", "minimal", "high", "xhigh"] };
    const cat = (m: typeof four) => [{ ...catalog[1]!, models: [m] }];
    const legacy = { ...baseModel, customProviders: [{ ...baseModel.customProviders![0]!, models: [{ id: "added" }] }] };
    expect(buildGroups(baseModel, cat(four))[1]?.models[0]?.supportedThinkingLevels).toEqual(["careful"]);
    expect(buildGroups(legacy, cat(four))[1]?.models[0]?.supportedThinkingLevels).toEqual(["off", "minimal", "high", "xhigh"]);
    expect(buildGroups(legacy, cat({ ...four, reasoning: false, supportedThinkingLevels: ["off"] }))[1]?.models[0]?.reasoning)
      .toBe(false);
  });

  it("handles OAuth catalog modes, default provider resolution, and ModelSelectionFields layouts", () => {
    const sub = oauthSub();
    const subIds = sub.models.map((m) => m.id);
    const manual = { ...noApis, subscriptionModels: { "openai-codex": [{ id: "manually-added" }] } };
    const oauthCases: Array<[typeof noApis, Partial<ProviderCatalogItem>, string[] | undefined]> = [
      [noApis, {}, subIds],
      [noApis, { authenticated: false }, undefined],
      [noApis, { modelCatalogSource: "preset" }, undefined],
      [noApis, { modelCatalogSource: "remote" }, subIds],
      [noApis, { modelCatalogSource: "configured" }, subIds],
      [manual, { modelCatalogSource: "preset" }, ["manually-added"]],
      [manual, { modelCatalogSource: "remote" }, ["manually-added", ...subIds]],
      [manual, { modelCatalogSource: "preset", authenticated: false }, undefined],
      [manual, { modelCatalogSource: "preset", configuredModels: [] }, undefined],
    ];
    for (const [mv, over, want] of oauthCases) {
      expect(buildGroups(mv, [oauthSub(over)])[0]?.models.map((m) => m.id)).toEqual(want);
    }

    for (const [over, want] of [
      [{ defaultProvider: undefined, defaultModel: "" }, ""],
      [{ defaultProvider: "", defaultModel: "" }, ""],
      [{ defaultProvider: undefined, gatewayDisabled: true }, ""],
      [{ defaultProvider: undefined }, "kulo-gateway"],
    ] as const) expect(selectedDefaultProvider({ ...baseModel, ...over })).toBe(want);

    for (const layout of ["form", "settings", "compact"] as const) {
      const html = renderSel([], "", "", layout, true);
      expectContains(html, 'aria-label="默认供应商"', 'aria-label="默认模型"', 'aria-label="默认思考强度"', "未选择");
      expectLacks(html, 'role="radio', "gpt-4o", "中等");
    }

    const longProv = "Long provider connection with a regional endpoint";
    const longId = "model-with-a-long-configured-id-and-version-2026-11-17";
    const compact = renderSel(
      [{ providerId: "api-long", label: longProv, models: [toProviderModelItem({ id: longId, reasoning: true })] }],
      "api-long",
      longId,
      "compact",
    );
    expectContains(compact, longProv, `title="${longId}"`, `value="${longId}"`, 'aria-label="模型"');

    const unlisted = renderSel([], "kulo-gateway", "legacy-model");
    expectContains(unlisted, "兼容网关", "legacy-model（未添加）");
    expectLacks(unlisted, 'data-key="legacy-model"');
  });

  const provider = makeProvider({
    id: "api-demo",
    name: "Demo",
    builtin: false,
    supportsOAuth: false,
    api: "openai-responses",
    models: [toProviderModelItem({ id: "demo-chat" })],
  });
  const cacheSettings = makeSettings({ blocks: { model: { value: { ...baseModel, gatewayDisabled: true, defaultModel: "demo-chat" } } }});
  const res = (...providers: ProviderCatalogItem[]) => ({ providers });

  it("preloads catalog cache once, ignores non-catalog changes, and applies immediate updates", async () => {
    const p1 = deferred<{ providers: ProviderCatalogItem[] }>();
    const load = vi.fn().mockReturnValue(p1.promise);
    const cache = new ProviderCatalogCache(load);
    const preload = cache.ensure();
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
    expect(cache.getSnapshot().providers).toEqual([provider, sub]);
    cache.updateProvider({ ...provider, models: [] });
    expect(cache.getSnapshot().providers[0]!.models).toEqual([]);
    cache.updateProvider(null, provider.id);
    expect(cache.getSnapshot().providers).toEqual([sub]);
  });

  it.each([
    ["endpoint", (s: KuloSettingsView) => { s.blocks.model.value.customProviders![0]!.baseUrl = "https://other.example.test/v1"; }],
    ["models", (s: KuloSettingsView) => { s.blocks.model.value.customProviders![0]!.models.push({ id: "new-chat" }); }],
    ["selection", (s: KuloSettingsView) => { s.blocks.model.value.defaultModel = "new-chat"; }],
    ["context", (s: KuloSettingsView) => { s.blocks.model.value.contextWindow = 128000; }],
    ["roles", (s: KuloSettingsView) => {
      s.blocks.roles.value.worker = { id: "worker", label: "W", whenToUse: "", prompt: "", readOnly: false, provider: "api-demo", modelId: "new-chat" };
    }],
    ["gateway key", (s: KuloSettingsView) => { s.blocks.model.hasApiKey = true; }],
  ])("refreshes catalog after a %s change", async (_name, mutate) => {
    const load = vi.fn().mockResolvedValue(res(provider));
    const cache = new ProviderCatalogCache(load);
    await cache.configure(cacheSettings);
    const next = structuredClone(cacheSettings);
    mutate(next);
    await cache.configure(next);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("prevents stale catalog overwrites, retains catalog on error/retry, and isolates Hub scopes", async () => {
    const stale = deferred<{ providers: ProviderCatalogItem[] }>();
    const current = { ...provider, authenticated: false, authType: undefined };
    const load = vi.fn() .mockResolvedValueOnce(res(provider)) .mockReturnValueOnce(stale.promise) .mockResolvedValueOnce(res(current));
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
    expect(cache.getSnapshot().providers).toEqual([current]);
    expect(load).toHaveBeenCalledTimes(3);

    const err = new Error("Catalog unavailable");
    const errCache = new ProviderCatalogCache(
      vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce(res(provider)).mockRejectedValueOnce(err).mockResolvedValueOnce(res()),
    );
    await errCache.ensure();
    expect(errCache.getSnapshot()).toMatchObject({ loaded: false, error: err });
    await errCache.refresh();
    await errCache.refresh();
    expect(errCache.getSnapshot()).toMatchObject({ providers: [provider], loaded: true, error: err });
    await errCache.refresh();
    expect(errCache.getSnapshot()).toMatchObject({ providers: [], loaded: true, error: null });

    const scopeStale = deferred<{ providers: ProviderCatalogItem[] }>();
    const scoped = new ProviderCatalogCache(
      vi.fn().mockResolvedValueOnce(res(provider)).mockReturnValueOnce(scopeStale.promise).mockResolvedValueOnce(res()),
    );
    scoped.setScope("first-hub");
    await scoped.ensure();
    const r = scoped.refresh();
    await Promise.resolve();
    scoped.setScope("second-hub");
    expect(scoped.getSnapshot()).toMatchObject({ providers: [], loaded: false });
    scopeStale.resolve(res(provider));
    await r;
    expect(scoped.getSnapshot()).toMatchObject({ providers: [], loaded: true });
  });

  it("normalizes modalities without aliasing and resolves custom/legacy thinking levels", () => {
    const five = makeProviderModel({
      id: "five",
      reasoning: false,
      modalities: ["text", "image", "audio", "video", "pdf"],
      supportedThinkingLevels: ["off"],
    });
    const restored = getModelModalities({}, five);
    expect(restored).toEqual(["text", "image", "audio", "video", "pdf"]);
    restored.pop();
    expect(five.modalities).toContain("pdf");
    for (const [got, want] of [
      [getModelModalities({}), ["text"]],
      [getModelModalities({ vision: true }, five), ["text", "image"]],
      [getModelModalities({ vision: false }, five), ["text"]],
      [getModelModalities({ modalities: [], vision: true }, five), ["text"]],
    ] as const) expect(got).toEqual(want);
    expect(toProviderModelItem({ id: "unknown" })).toMatchObject({ modalities: ["text"], vision: false });
    expect(toProviderModelItem({ id: "five", modalities: [...five.modalities], vision: false }, undefined, { ...five, modalities: ["text"] }))
      .toMatchObject({ modalities: five.modalities, vision: true });
    expect(toProviderModelItem({ id: "five", modalities: ["audio", "pdf"], vision: true }, undefined, five))
      .toMatchObject({ modalities: ["audio", "pdf"], vision: false });

    const defaults = defaultModelThinkingLevels("openai-responses");
    expect(defaults.map((l) => l.id)).toEqual(["off", "low", "medium", "high", "xhigh"]);
    const saved = [
      ...defaults,
      { id: "custom-deep", label: "深入推理", value: "max" },
      { id: "custom-fast", label: "快速回答", value: "minimal" },
    ];
    expect(getModelThinkingLevels({ thinkingLevels: saved }, "openai-responses")).toEqual(saved);
    const m = toProviderModelItem({ id: "model", reasoning: true, thinkingLevels: saved });
    expect(modelEffortOptions(m).at(-2)).toEqual({ value: "custom-deep", label: "深入推理" });
    expect(clampModelEffort("custom-deep", m)).toBe("custom-deep");
    expect(clampModelEffort("medium", { ...m, thinkingLevels: [{ id: "off", label: "关闭", value: "off" }] })).toBe("off");
    expect(modelEffortOptions(toProviderModelItem({ id: "r", reasoning: true })))
      .toEqual([{ value: "off", label: "关闭" }, { value: "low", label: "低" }, { value: "medium", label: "中" }, { value: "high", label: "高" }]);
    expect(modelEffortOptions(toProviderModelItem({ id: "n", reasoning: false }))).toEqual([{ value: "off", label: "关闭" }]);
    expect(modelEffortOptions({ ...m, thinkingEnabled: false })).toEqual([{ value: "off", label: "关闭" }]);

    expect(getModelThinkingLevels({ thinkingLevelMap: { low: "minimal", high: "max", medium: null } }, "openai-responses"))
      .toEqual([{ id: "off", label: "off", value: "off" }, { id: "low", label: "low", value: "minimal" }, { id: "high", label: "high", value: "max" }]);
    expect(defaultModelThinkingLevels("google-generative-ai").at(-1)).toEqual({ id: "xhigh", label: "xhigh", value: "xhigh" });
    expect(allowedWireEfforts("google-generative-ai").map((o) => o.value)).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect([normalizeWireForApi("xhigh", "google-vertex"), normalizeWireForApi("max", "google-vertex")]).toEqual(["xhigh", "high"]);
    expect(getModelThinkingLevels({ thinkingLevelMap: { off: null, high: "high" } }, "google-generative-ai"))
      .toEqual([{ id: "high", label: "high", value: "high" }]);
    expect(getModelThinkingLevels({ thinkingLevelMap: { off: null } }, "google-generative-ai").map((l) => l.id))
      .toEqual(["low", "medium", "high", "xhigh"]);
    expect(buildGroups(noApis, [])).toEqual([]);
    expect(buildGroups(baseModel, [])[1]!.models[0])
      .toMatchObject({ thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }], supportedThinkingLevels: ["careful"] });
  });

  const bgGroups: ProviderModelGroup[] = [{
    providerId: "api-deepseek",
    label: "DeepSeek",
    models: [
      toProviderModelItem({ id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false }),
      toProviderModelItem({ id: "deepseek-reasoner", name: "DeepSeek Reasoner", reasoning: true }),
    ],
  }];
  const renderBg = (backgroundModel: AssistantBackgroundModelStatus, localHost = true) =>
    ssr(
      <BackgroundModelSection
        groups={bgGroups}
        connected
        modelRevision={backgroundModel.revision}
        providersSignature="api-deepseek:1:api_key:2"
        initialView={{ backgroundModel, localHost }}
      />,
    );

  it.each<readonly [string, AssistantBackgroundModelStatus, boolean, string[], string[]]>([
    ["auto mode", { mode: "auto", running: true, revision: 1 }, true,
      ["后台处理模型", 'aria-label="后台处理模型说明"', "跟随默认模型"], ['data-slot="combo-box"', "思考强度"]],
    ["kulo-provider active", { mode: "kulo-provider", providerId: "api-deepseek", modelId: "deepseek-chat", running: true, revision: 2 }, true,
      ["DeepSeek", 'data-slot="combo-box"'], ["思考强度"]],
    ["kulo-provider unavailable fallback",
      { mode: "kulo-provider", providerId: "api-removed", modelId: "old-mini", running: false, error: "已选后台模型不可用，当前临时回退至默认模型", revision: 3 }, true,
      ["api-removed（不可用）", "old-mini（未添加）", "已选后台模型不可用，当前临时回退至默认模型", "切回默认"], []],
    ["local managed running", { mode: "local-managed", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: true, revision: 4 }, true,
      ["本机托管（oMLX）", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "运行中", "切回默认"], ["重新启动"]],
    ["host managed stopped", { mode: "local-managed", engine: "ollama", modelId: "qwen3:4b", running: false, error: "ollama 进程已退出", revision: 5 }, false,
      ["主机托管（Ollama）", "未运行", "重新启动", "ollama 进程已退出"], []],
  ])("renders background model %s", (_name, status, localHost, want, absent) => {
    const html = renderBg(status, localHost);
    expectContains(html, ...want);
    expectLacks(html, ...absent);
  });

  it("keeps cancel-and-reset clickable while a background model deploy job is running", () => {
    const html = renderBg({
      mode: "auto",
      engine: "omlx",
      modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit",
      running: false,
      revision: 6,
      job: {
        id: "amb-1", operation: "deploy", status: "running",
        progress: "正在拉起 omlx 并加载 mlx-community/Qwen3-4B-Instruct-2507-4bit…", updatedAt: Date.now(),
      },
    });
    expectContains(html, "正在拉起 omlx", "取消并切回默认");
    expect(html.match(/<button\b[^>]*>取消并切回默认<\/button>/)?.[0] ?? "").not.toContain("disabled");
  });
});
