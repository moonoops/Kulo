import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { KuloSettingsView } from "@kulo/protocol";
import { makeProvider, makeSettings } from "../../../test/helpers/fixtures";
import { ModelSelectionFields } from "./model-selection-fields";
import { buildProviderModelGroups, clampModelEffort, selectedDefaultProvider, toProviderModelItem } from "./settings-helpers";

const model = makeSettings({
  blocks: {
    model: {
      value: {
        baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-responses", defaultModel: "stale-model", thinkingLevel: "high",
        gatewayModels: [{ id: "gateway-added" }], defaultProvider: "api-demo",
        customProviders: [{ id: "api-demo", name: "Demo", api: "openai-responses", baseUrl: "http://127.0.0.1:9/v1",
          models: [{ id: "added", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] }, { id: "added" }] }],
      },
    },
  },
}).blocks.model.value;
const catalog = ["kulo-gateway", "api-demo", "openai"].map((id) => makeProvider({
  id, name: id, builtin: id !== "api-demo", isGateway: id === "kulo-gateway", supportsOAuth: id === "openai",
  api: "openai-responses", models: [toProviderModelItem({ id: "catalog-only" }), toProviderModelItem({ id: "stale-model" })],
}));
const oauthSub = (extra: Partial<typeof catalog[2]> = {}) => ({ ...catalog[2]!, id: "openai-codex", authType: "oauth" as const, ...extra });
const noApis = { ...model, gatewayDisabled: true, customProviders: [] };

describe("configured model selection", () => {
  it("excludes image generation outputs from every API and subscription group while preserving vision chat", () => {
    const configured: KuloSettingsView["blocks"]["model"]["value"] = {
      ...model,
      gatewayModels: [{ id: "gpt-image-2.6-flare" }, { id: "gateway-vision", modalities: ["text", "image"] }],
      customProviders: [{ ...model.customProviders![0]!, models: [{ id: "added" }, { id: "custom-render", purpose: "image" as const }] }],
    };
    const sub = oauthSub({
      modelCatalogSource: "remote",
      models: [
        toProviderModelItem({ id: "gpt-image-2.5-sunburst" }),
        toProviderModelItem({ id: "metadata-render", outputModalities: ["image"] }),
        toProviderModelItem({ id: "subscription-vision", modalities: ["text", "image"] }),
      ],
    });
    const groups = buildProviderModelGroups(configured, [...catalog, sub]);
    expect(groups.map((g) => [g.providerId, g.models.map((i) => i.id)])).toEqual([
      ["kulo-gateway", ["gateway-vision"]], ["api-demo", ["added"]], ["openai-codex", ["subscription-vision"]],
    ]);
    expect(groups[0]!.models[0]!.vision).toBe(true);
  });

  it("only exposes explicitly added API models, excluding the catalog, old default and duplicate IDs", () => {
    const groups = buildProviderModelGroups(model, catalog);
    expect(groups.map((g) => [g.providerId, g.models.map((i) => i.id)])).toEqual([["kulo-gateway", ["gateway-added"]], ["api-demo", ["added"]]]);
    expect(groups[1]?.models[0]?.thinkingLevels?.[0]?.label).toBe("仔细思考");
    expect(clampModelEffort("high", groups[1]!.models[0]!)).toBe("careful");
  });

  it("keeps configured connections with empty model lists without filling them from catalogs", () => {
    const empty = { ...model, gatewayDisabled: true, customProviders: [{ ...model.customProviders![0]!, models: [] }] };
    expect(buildProviderModelGroups(empty, catalog)).toEqual([{ providerId: "api-demo", label: "Demo", models: [] }]);
    expect(buildProviderModelGroups({ ...empty, customProviders: [], defaultModel: "", defaultProvider: "" }, catalog)).toEqual([]);
  });

  it("uses catalog metadata only for explicitly added models and lets saved overrides win", () => {
    const existing = toProviderModelItem({ id: "added" });
    const withCatalog = (m: typeof existing) => [{ ...catalog[1]!, models: [m] }];
    const fourLevels = { ...existing, supportedThinkingLevels: ["off", "minimal", "high", "xhigh"] };
    expect(buildProviderModelGroups(model, withCatalog(fourLevels))[1]?.models[0]?.supportedThinkingLevels).toEqual(["careful"]);
    const legacy = { ...model, customProviders: [{ ...model.customProviders![0]!, models: [{ id: "added" }] }] };
    expect(buildProviderModelGroups(legacy, withCatalog(fourLevels))[1]?.models[0]?.supportedThinkingLevels).toEqual(["off", "minimal", "high", "xhigh"]);
    const nonReasoning = { ...existing, reasoning: false, supportedThinkingLevels: ["off"] };
    expect(buildProviderModelGroups(legacy, withCatalog(nonReasoning))[1]?.models[0]?.reasoning).toBe(false);
  });

  it("exposes connected OAuth subscription models and excludes unconnected subscriptions", () => {
    const sub = oauthSub();
    expect(buildProviderModelGroups(noApis, [sub])[0]).toMatchObject({ providerId: "openai-codex", models: sub.models });
    expect(buildProviderModelGroups(noApis, [{ ...sub, authenticated: false }])).toEqual([]);
  });

  it("does not offer a subscription's preset directory as remotely discovered models", () => {
    const sub = oauthSub({ modelCatalogSource: "preset" });
    expect(buildProviderModelGroups(noApis, [sub])).toEqual([]);
    expect(buildProviderModelGroups(noApis, [{ ...sub, modelCatalogSource: "remote" }])[0]?.models).toEqual(sub.models);
    expect(buildProviderModelGroups(noApis, [{ ...sub, modelCatalogSource: "configured" }])[0]?.models).toEqual(sub.models);
  });

  it("keeps explicitly added subscription models without mixing in its preset catalog", () => {
    const sub = oauthSub({ modelCatalogSource: "preset" });
    const configured = { ...noApis, subscriptionModels: { "openai-codex": [{ id: "manually-added" }] } };
    expect(buildProviderModelGroups(configured, [sub])[0]?.models.map((i) => i.id)).toEqual(["manually-added"]);
    expect(buildProviderModelGroups(configured, [{ ...sub, modelCatalogSource: "remote" }])[0]?.models.map((i) => i.id)).toEqual(["manually-added", ...sub.models.map((i) => i.id)]);
    expect(buildProviderModelGroups(configured, [{ ...sub, authenticated: false }])).toEqual([]);
    expect(buildProviderModelGroups(configured, [{ ...sub, configuredModels: [] }])).toEqual([]);
  });

  it("starts with no provider selection while preserving explicitly selected legacy gateways", () => {
    expect(selectedDefaultProvider({ ...model, defaultProvider: undefined, defaultModel: "" })).toBe("");
    expect(selectedDefaultProvider({ ...model, defaultProvider: "", defaultModel: "" })).toBe("");
    expect(selectedDefaultProvider({ ...model, defaultProvider: undefined, gatewayDisabled: true })).toBe("");
    expect(selectedDefaultProvider({ ...model, defaultProvider: undefined })).toBe("kulo-gateway");
  });

  it.each(["form", "settings", "compact"] as const)("preserves labelled, unselected controls in the %s layout", (layout) => {
    const html = renderToStaticMarkup(<ModelSelectionFields groups={[]} providerId="" modelId="" thinkingLevel="medium"
      onProviderChange={() => {}} onModelChange={() => {}} onThinkingChange={() => {}} defaults layout={layout} />);
    for (const s of ['aria-label="默认供应商"', 'aria-label="默认模型"', 'aria-label="默认思考强度"', "未选择"]) expect(html).toContain(s);
    for (const s of ['role="radio', "gpt-4o", "中等"]) expect(html).not.toContain(s);
  });

  it("preserves full connection and model names when compact controls have limited width", () => {
    const providerName = "Long provider connection with a regional endpoint";
    const modelId = "model-with-a-long-configured-id-and-version-2026-11-17";
    const html = renderToStaticMarkup(<ModelSelectionFields groups={[{ providerId: "api-long", label: providerName,
      models: [toProviderModelItem({ id: modelId, reasoning: true })] }]} providerId="api-long" modelId={modelId}
      thinkingLevel="high" layout="compact" onProviderChange={() => {}} onModelChange={() => {}} onThinkingChange={() => {}} />);
    for (const s of [providerName, `title="${modelId}"`, `value="${modelId}"`, 'aria-label="模型"']) expect(html).toContain(s);
  });

  it("shows an existing unlisted model without adding it as a selectable option", () => {
    const html = renderToStaticMarkup(<ModelSelectionFields groups={[]} providerId="kulo-gateway" modelId="legacy-model" thinkingLevel="high"
      onProviderChange={() => {}} onModelChange={() => {}} onThinkingChange={() => {}} />);
    expect(html).toContain("兼容网关");
    expect(html).toContain("legacy-model（未添加）");
    expect(html).not.toContain('data-key="legacy-model"');
  });
});
