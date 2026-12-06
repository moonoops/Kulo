import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { KuloSettingsView, ProviderCatalogItem } from "@kulo/protocol";
import { makeProvider, makeProviderModel, makeSettings } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { ModelSelectionFields } from "./model-selection-fields";
import { ProviderCatalogCache, providerCatalogSettingsKey } from "./provider-catalog";
import {
  allowedWireEfforts, buildProviderModelGroups as buildGroups, clampModelEffort,
  defaultModelThinkingLevels, getModelModalities, getModelThinkingLevels,
  modelEffortOptions, normalizeWireForApi, selectedDefaultProvider,
  toProviderModelItem as toItem, type ProviderModelGroup,
} from "./settings-helpers";

const noop = () => {};
const baseModel: KuloSettingsView["blocks"]["model"]["value"] = {
  ...makeSettings().blocks.model.value,
  baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-responses", defaultModel: "stale-model", thinkingLevel: "high",
  gatewayModels: [{ id: "gateway-added" }], defaultProvider: "api-demo",
  customProviders: [{
    id: "api-demo", name: "Demo", api: "openai-responses", baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "added", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] }, { id: "added" }],
  }],
};
const catalog = ["kulo-gateway", "api-demo", "openai"].map((id) => makeProvider({
  id, name: id, builtin: id !== "api-demo", isGateway: id === "kulo-gateway",
  supportsOAuth: id === "openai", api: "openai-responses",
  models: [toItem({ id: "catalog-only" }), toItem({ id: "stale-model" })],
}));
const oauthSub = (over: Partial<ProviderCatalogItem> = {}) =>
  ({ ...catalog[2]!, id: "openai-codex", authType: "oauth" as const, ...over });
const noApis = { ...baseModel, gatewayDisabled: true, customProviders: [] };
const groupIds = (groups: ProviderModelGroup[]) => groups.map((g) => [g.providerId, g.models.map((m) => m.id)]);
const renderSel = (
  groups: ProviderModelGroup[], providerId: string, modelId: string,
  layout: "form" | "settings" | "compact" = "form", defaults = false,
) => renderToStaticMarkup(
  <ModelSelectionFields
    groups={groups} providerId={providerId} modelId={modelId} thinkingLevel="high"
    defaults={defaults} layout={layout} onProviderChange={noop} onModelChange={noop} onThinkingChange={noop}
  />,
);

describe("configured model selection", () => {
  it("filters image outputs, deduplicates custom models, keeps empty lists, and honors saved overrides", () => {
    const media = {
      ...baseModel,
      gatewayModels: [{ id: "gpt-image-2.6-flare" }, { id: "gateway-vision", modalities: ["text" as const, "image" as const] }],
      customProviders: [{ ...baseModel.customProviders![0]!, models: [{ id: "added" }, { id: "custom-render", purpose: "image" as const }] }],
    };
    const sub = oauthSub({
      modelCatalogSource: "remote",
      models: [
        toItem({ id: "gpt-image-2.5-sunburst" }),
        toItem({ id: "metadata-render", outputModalities: ["image"] }),
        toItem({ id: "subscription-vision", modalities: ["text", "image"] }),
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

    const four = { ...toItem({ id: "added" }), supportedThinkingLevels: ["off", "minimal", "high", "xhigh"] };
    const cat = (m: typeof four) => [{ ...catalog[1]!, models: [m] }];
    const legacy = { ...baseModel, customProviders: [{ ...baseModel.customProviders![0]!, models: [{ id: "added" }] }] };
    expect(buildGroups(baseModel, cat(four))[1]?.models[0]?.supportedThinkingLevels).toEqual(["careful"]);
    expect(buildGroups(legacy, cat(four))[1]?.models[0]?.supportedThinkingLevels).toEqual(["off", "minimal", "high", "xhigh"]);
    expect(buildGroups(legacy, cat({ ...four, reasoning: false, supportedThinkingLevels: ["off"] }))[1]?.models[0]?.reasoning).toBe(false);
  });

  it("handles OAuth catalog modes, default provider resolution, and ModelSelectionFields layouts", () => {
    const sub = oauthSub(), subIds = sub.models.map((m) => m.id);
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
      for (const s of ['aria-label="默认供应商"', 'aria-label="默认模型"', 'aria-label="默认思考强度"', "未选择"]) expect(html).toContain(s);
      for (const s of ['role="radio', "gpt-4o", "中等"]) expect(html).not.toContain(s);
    }

    const longProv = "Long provider connection with a regional endpoint";
    const longId = "model-with-a-long-configured-id-and-version-2026-11-17";
    const compact = renderSel(
      [{ providerId: "api-long", label: longProv, models: [toItem({ id: longId, reasoning: true })] }],
      "api-long", longId, "compact",
    );
    for (const s of [longProv, `title="${longId}"`, `value="${longId}"`, 'aria-label="模型"']) expect(compact).toContain(s);

    const unlisted = renderSel([], "kulo-gateway", "legacy-model");
    expect(unlisted).toContain("兼容网关");
    expect(unlisted).toContain("legacy-model（未添加）");
    expect(unlisted).not.toContain('data-key="legacy-model"');
  });
});

describe("shared provider catalog cache", () => {
  const provider = makeProvider({
    id: "api-demo", name: "Demo", builtin: false, supportsOAuth: false,
    api: "openai-responses", models: [toItem({ id: "demo-chat" })],
  });
  const settings = makeSettings({ blocks: { model: { value: { ...baseModel, gatewayDisabled: true, defaultModel: "demo-chat" } } } });
  const res = (...providers: ProviderCatalogItem[]) => ({ providers });

  it("preloads once, ignores non-catalog changes, and applies immediate updates", async () => {
    const p1 = deferred<{ providers: ProviderCatalogItem[] }>();
    const load = vi.fn().mockReturnValue(p1.promise);
    const cache = new ProviderCatalogCache(load);
    const preload = cache.ensure();
    expect(cache.configure(settings)).toBe(preload);
    p1.resolve(res(provider));
    await preload;
    const ready = cache.getSnapshot();
    cache.subscribe(vi.fn())();
    await cache.configure(structuredClone(settings));
    await cache.ensure();
    expect(load).toHaveBeenCalledOnce();
    expect(cache.getSnapshot()).toBe(ready);

    const next = structuredClone(settings);
    next.globalRevision++;
    next.blocks.model.revision++;
    next.blocks.model.value.thinkingLevel = "low";
    next.blocks.model.value.compaction = { enabled: true, reserveTokens: 8192, keepRecentTokens: 16000, backgroundTokens: 16000 };
    expect(providerCatalogSettingsKey(next)).toBe(providerCatalogSettingsKey(settings));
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
  ])("refreshes after a %s change", async (_name, mutate) => {
    const load = vi.fn().mockResolvedValue(res(provider));
    const cache = new ProviderCatalogCache(load);
    await cache.configure(settings);
    const next = structuredClone(settings);
    mutate(next);
    await cache.configure(next);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("prevents stale overwrites, retains catalog on error/retry, and isolates Hub scopes", async () => {
    const stale = deferred<{ providers: ProviderCatalogItem[] }>();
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
});

describe("model modalities and thinking levels", () => {
  it("normalizes modalities without aliasing and resolves custom/legacy thinking levels", () => {
    const five = makeProviderModel({
      id: "five", reasoning: false, modalities: ["text", "image", "audio", "video", "pdf"], supportedThinkingLevels: ["off"],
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
    expect(toItem({ id: "unknown" })).toMatchObject({ modalities: ["text"], vision: false });
    expect(toItem({ id: "five", modalities: [...five.modalities], vision: false }, undefined, { ...five, modalities: ["text"] }))
      .toMatchObject({ modalities: five.modalities, vision: true });
    expect(toItem({ id: "five", modalities: ["audio", "pdf"], vision: true }, undefined, five))
      .toMatchObject({ modalities: ["audio", "pdf"], vision: false });

    const defaults = defaultModelThinkingLevels("openai-responses");
    expect(defaults.map((l) => l.id)).toEqual(["off", "low", "medium", "high", "xhigh"]);
    const saved = [
      ...defaults,
      { id: "custom-deep", label: "深入推理", value: "max" },
      { id: "custom-fast", label: "快速回答", value: "minimal" },
    ];
    expect(getModelThinkingLevels({ thinkingLevels: saved }, "openai-responses")).toEqual(saved);
    const m = toItem({ id: "model", reasoning: true, thinkingLevels: saved });
    expect(modelEffortOptions(m)).toContainEqual({ value: "custom-deep", label: "深入推理" });
    expect(modelEffortOptions(m)).toHaveLength(7);
    expect(modelEffortOptions({ ...m, reasoning: false })).toEqual([{ value: "off", label: "关闭" }]);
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
});
