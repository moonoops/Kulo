import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import * as P from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, is, len, mo, rej, stubStorage } from "../../../test/helpers/fixtures";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import * as preferences from "../../components/cat-preferences";
import { kuloRest } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import { AppearanceCustomizationCard, detectAppearanceFont } from "./appearance-customization-card";
import { AppearanceModule } from "./appearance-module";
import { ADD_IMAGE_PROMPT, IMAGE_ROUTING_PROMPT } from "./capability-views";
import { DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktopPreferencesBridge, type DesktopPreferencesBridge } from "./desktop-preferences";
import { ImageCapabilitiesPanel, ImageTestModal } from "./image-capabilities-panel";
import * as ice from "./image-capability-editor";
import { ImageProviderPicker, prepareImageCandidateDraft, selectableImageCandidateIds } from "./image-provider-picker";
import { ImageRoutingEditor, moveImageRoutingRule } from "./image-routing-editor";
import { imageModelOptions } from "./option-labels";

const { presses, switches } = vi.hoisted(() => ({
  presses: new Map<string, (() => void) | undefined>(),
  switches: new Map<string, { onChange?: (selected: boolean) => void; isSelected?: boolean }>(),
}));

vi.mock("@heroui/react", async (orig) =>
  (await import("../../../test/helpers/react-harness")).mockHeroUiModule(await orig(), { presses, switches }));

afterEach(() => {
  presses.clear();
  switches.clear();
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("image configuration UI and left workspace handoff", () => {
  const preset = P.IMAGE_MODEL_PRESETS.find((i) => i.modelId === "gpt-image-2.6-flare")!;
  const draft = {
    name: preset.name, adapter: preset.adapter, baseUrl: preset.baseUrl,
    modelId: preset.modelId, imageProfile: preset.profile, defaults: preset.defaults,
  };
  const workspace: P.CapabilitiesWorkspaceSnapshot = {
    revision: 1, capabilities: [], connections: [], skills: [], skillRevision: 1, jobs: [], inputs: [],
    imageSetup: {
      providers: [
        {
          id: "google-api", name: "Google API", api: "google-generative-ai",
          baseUrl: "https://images.example.test/v1beta", authType: "api_key", authenticated: true, imageSupported: true,
        },
        { id: "subscription", name: "ChatGPT", authType: "oauth", authenticated: true, imageSupported: false, reason: "此授权暂不支持生图" },
      ],
    },
  };
  const discovery: P.ImageModelDiscovery = {
    id: "discovery-a", clientId: "client-a", status: "partial", createdAt: 1,
    errors: [{ providerId: "offline", providerName: "离线服务", error: "无法连接" }],
    candidates: [
      {
        id: "candidate-a", providerId: "provider-a", providerName: "我的供应商",
        baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: preset.modelId,
        name: preset.name, alreadyAdded: false, imageProfile: preset.profile, evidence: "catalog",
      },
      {
        id: "candidate-added", providerId: "provider-a", providerName: "我的供应商",
        baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: "gpt-image-2.5-flare",
        name: "已添加模型", alreadyAdded: true, evidence: "catalog",
      },
    ],
  };

  it("builds draft configs, switches presets, normalizes conflicts, reloads stale revisions", () => {
    const next = ice.createImageDraftConfig(workspace);
    mo(next, { adapter: "gemini-image", credentialProviderId: "google-api", modelId: "gemini-nano-banana-2.1", allowTaskGeneration: true });
    expect(JSON.stringify(next)).not.toContain("apiKey");
    mo(ice.createImageDraftConfig({
      ...workspace,
      imageSetup: {
        providers: [{
          id: "p", name: "Proxy", api: "openai-completions", baseUrl: "https://proxy.example/v1",
          authType: "api_key", authenticated: true, imageSupported: true,
        }],
      },
    }), { adapter: "openai-image", modelId: "", name: "" });

    const switched = ice.applyImageModelPreset({ ...draft, name: "产品图", baseUrl: "https://proxy.test/v1" }, "gemini-nano-banana-2.1", true);
    mo(switched, { name: "产品图", adapter: "gemini-image", baseUrl: "https://proxy.test/v1" });
    is(ice.applyImageModelPreset(switched, "unknown-model", true).imageProfile, undefined);

    eq(ice.mergeImageGenerationParameters({ format: "gif", frameCount: 9, frameDurationMs: 200 }, { background: "transparent" }),
      { format: "png", background: "transparent" });
    eq(ice.mergeImageGenerationParameters({ format: "png", background: "transparent", count: 4 }, { format: "svg" }),
      { format: "svg", background: "auto", count: 1 });

    const cap = {
      id: "image-one", name: "图片", connectionId: "media-one", kind: "image" as const,
      modelId: preset.modelId, formats: preset.profile.formats, supportsEdit: true, enabled: true,
      isDefault: true, allowTaskGeneration: true, maxOutputs: 1, revision: 7, status: "ready" as const,
      createdAt: 1, updatedAt: 1, imageProfile: preset.profile, defaults: preset.defaults,
    };
    const wsWithCap = {
      ...workspace,
      capabilities: [cap],
      connections: [{
        id: "media-one", name: "共享服务", adapter: "openai-image" as const,
        baseUrl: "https://example.test/v1", credentialProviderId: "api-key-provider", hasCredential: true, revision: 2,
      }],
    };
    const fromCap = ice.imageConfigFromCapability(wsWithCap, cap);
    const pair = imageModelOptions({
      ...wsWithCap,
      capabilities: [cap, { ...cap, id: "image-two", connectionId: "media-two" }],
      connections: [...wsWithCap.connections, { ...wsWithCap.connections[0]!, id: "media-two", name: "第二个连接" }],
    });
    eq(pair.records.map(c => c.name), ["图片 · 共享服务", "图片 · 第二个连接"]);
    is(cap.name, "图片");
    mo(fromCap, { id: "image-one", expectedRevision: 7, credentialProviderId: "api-key-provider" });
    is(ice.reloadImageDraftConfiguration(wsWithCap, {
      id: "d1", clientId: "client-a", revision: 2, updatedAt: 2, config: { ...fromCap, expectedRevision: 1, name: "过期" },
    }).name, "图片");
  });

  it("renders fields, enforces clientId ownership, validates candidates, orders routing", async () => {
    has(ssr(<ice.ImageCapabilityFields
      config={{ ...draft, defaults: { format: "gif", frameCount: 9, frameDurationMs: 200 } }}
      providers={workspace.imageSetup!.providers} apiKey="" onChange={vi.fn()} onApiKeyChange={vi.fn()} />),
      ["图片尺寸", 'type="password"']);

    const foreign = {
      ...workspace,
      imageSetup: { ...workspace.imageSetup!, draft: { id: "d1", clientId: "client-b", revision: 1, config: draft, updatedAt: 1 }, discovery },
    };
    is(ssr(<ice.ImageCapabilityEditor workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />), "");
    has(ssr(<ImageProviderPicker workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />), [], ["我的供应商"]);

    const initial = { id: "shared", clientId: "client-a", revision: 1, config: draft, updatedAt: 1 };
    is(ssr(<ice.SharedImageCapabilityEditor workspace={{ ...workspace, revision: 2 }} clientId="client-a" connected onChanged={vi.fn()} initial={initial} />), "");

    const candidate = {
      ...discovery.candidates[0]!, id: "needs-cfg", adapter: "custom-image" as const,
      name: "待确认模型", needsConfiguration: true, configurationReason: "确认协议",
    };
    const discWithCfg = { ...discovery, candidates: [...discovery.candidates, candidate] };
    const another = { ...candidate, id: "second-source", providerId: "provider-b" };
    const sameName = { ...discovery, candidates: [...discovery.candidates, another] };
    has(ssr(<ImageProviderPicker workspace={{ ...workspace, imageSetup: { ...workspace.imageSetup!, discovery: sameName } }}
      clientId="client-a" connected onChanged={vi.fn()} />), ["我的供应商 · provider-a", "我的供应商 · provider-b"]);
    eq(selectableImageCandidateIds(discWithCfg, [candidate.id, "candidate-a", "candidate-added"]), ["candidate-a"]);
    has(ssr(<ImageProviderPicker workspace={{ ...workspace, imageSetup: { ...workspace.imageSetup!, discovery: discWithCfg } }}
      clientId="client-a" connected onChanged={vi.fn()} />), ['aria-label="配置待确认模型"']);

    const draftRes = { id: "d-cfg", clientId: "client-a", revision: 1, config: draft, updatedAt: 2 };
    const update = vi.spyOn(kuloRest, "updateImageDraft").mockResolvedValue(draftRes);
    await expect(prepareImageCandidateDraft(workspace, "client-a", candidate)).resolves.toBe(draftRes);
    await rej(prepareImageCandidateDraft({ ...workspace, imageSetup: { providers: [], draft: draftRes } }, "client-a", candidate),
      "保存或取消当前图像草稿");
    expect(update).toHaveBeenCalledOnce();

    const rules = ["one", "two", "three"].map((id) => ({ id, name: id, capabilityId: "m", enabled: true }));
    eq(moveImageRoutingRule(rules, "two", -1).map((r) => r.id), ["two", "one", "three"]);
    is(moveImageRoutingRule(rules, "three", 1), rules);
    has(ssr(<ImageRoutingEditor workspace={{
      ...workspace, imageRouting: { mode: "auto", preference: "balanced", instructions: "", rules: [{ id: "r1", name: "矢量图", capabilityId: "image-one", enabled: false }] },
    }} clientId="client-a" connected onChanged={vi.fn()} />), ["由 Kulo 自动判断"]);
  });

  it("hands actions to conversation and renders ImageTestModal + wide table contract", () => {
    const cap1 = {
      id: "image-one", name: "产品图", connectionId: "images", kind: "image" as const,
      modelId: preset.modelId, formats: ["png", "webp"] as ("png" | "webp")[],
      supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true,
      maxOutputs: 1, revision: 1, status: "unverified" as const, createdAt: 1, updatedAt: 1,
    };
    const multi: P.CapabilitiesWorkspaceSnapshot = {
      ...workspace,
      capabilities: [cap1, { ...cap1, id: "image-two", name: "海报图", isDefault: false, status: "ready" }],
      connections: [{ id: "images", name: "图片服务", adapter: "openai-image", hasCredential: true, revision: 1 }],
    };
    const onRequest = vi.fn();
    has(ssr(<ImageCapabilitiesPanel workspace={multi} clientId="client-one" target={{ kind: "capability", id: "image-one" }}
      connected loading={false} error={null} onRequest={onRequest} onRefresh={vi.fn()} />),
      ["kulo-settings-table-content--wide", "生图 · 编辑", "PNG · WEBP", "调用规则"]);
    for (const label of ["添加图像模型", "管理产品图", "修改规则"]) presses.get(label)!();
    eq(onRequest.mock.calls, [[undefined, ADD_IMAGE_PROMPT], [{ kind: "capability", id: "image-one" }], [undefined, IMAGE_ROUTING_PROMPT]]);

    const job: P.MediaJob = {
      id: "j1", operationId: "o1", capabilityId: "image-one", capabilityRevision: 1,
      connectionId: "images", adapter: "openai-image", modelId: preset.modelId, kind: "image",
      prompt: P.DEFAULT_IMAGE_TEST_PROMPT, inputAssetIds: [], format: "png", count: 1,
      source: { conversationId: 0, topicId: "root", setupClientId: "client-one" }, status: "completed",
      assets: [{ id: "a1", kind: "image", mimeType: "image/png", name: "cat-cone.png", size: 120, url: "/api/uploads/a1" }],
      createdAt: 10, updatedAt: 20,
    };
    has(ssr(<ImageTestModal capability={cap1} prompt={P.DEFAULT_IMAGE_TEST_PROMPT} onPromptChange={vi.fn()} job={job}
      submitting={false} disabled={false} onSubmit={vi.fn()} onClose={vi.fn()} onPreviewImage={vi.fn()} />),
      ["试生成 · 产品图", "cat-cone.png", "重新生成"]);

    const kuloCss = fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8");
    is(Number(/\.kulo-settings-table-content--wide,\s*\.kulo-skills-table-content\s*\{[^}]*min-width:\s*(\d+)px/.exec(kuloCss)?.[1]), 640);
  });
});

describe("Kulo appearance, desktop preferences UI, and review card", () => {
  let setItem: ReturnType<typeof stubStorage>["setItem"];
  beforeEach(() => {
    ({ setItem } = stubStorage("localStorage"));
    preferences.saveCatPreferences({ appearance: "auto", animated: true });
    vi.spyOn(preferences, "useCatPreferences").mockImplementation(preferences.getCatPreferences);
    switches.clear();
  });

  const renderApp = () => ssr(<AppearanceModule />);
  const toggle = (label: string, selected: boolean) => {
    const control = switches.get(label);
    expect(control?.onChange).toBeTypeOf("function");
    (control!.onChange as (s: boolean) => void)(selected);
  };

  it("exposes switches and updates cat preferences safely", () => {
    const html = renderApp();
    has(html, ['aria-label="Kulo 形象偏好"'], ["桌面客户端"]);
    for (const [k, v] of [["自动切换形象", true], ["动态", true], ["系统通知", true], ["提示音", false], ["应用角标", true]] as const) {
      is(switches.get(k)?.isSelected, v);
    }
    len(html.match(/role="switch"/g) ?? [], 5);

    preferences.saveCatPreferences({ appearance: "hat-scarf", animated: true });
    renderApp();
    toggle("动态", false);
    eq(preferences.getCatPreferences(), { appearance: "hat-scarf", animated: false, error: null });
    toggle("自动切换形象", true);
    eq(preferences.getCatPreferences(), { appearance: "auto", animated: false, error: null });

    renderApp();
    vi.stubGlobal("document", { querySelector: vi.fn(() => ({ getAttribute: () => "programmer" })) });
    toggle("自动切换形象", false);
    eq(preferences.getCatPreferences(), { appearance: "programmer", animated: false, error: null });

    for (const displayed of [null, "../unknown.webp", "auto"]) {
      preferences.saveCatPreferences({ appearance: "auto", animated: true });
      renderApp();
      vi.stubGlobal("document", { querySelector: () => (displayed === null ? null : { getAttribute: () => displayed }) });
      toggle("自动切换形象", false);
      eq(preferences.getCatPreferences(), { appearance: "sunglasses", animated: true, error: null });
    }
  });

  it("reports storage errors and renders desktop preferences with Electron bridge", () => {
    vi.mocked(preferences.useCatPreferences).mockReturnValueOnce({ appearance: "auto", animated: true, error: "read" });
    has(renderApp(), ["无法读取形象偏好"]);
    renderApp();
    setItem.mockImplementationOnce(() => { throw new DOMException("Storage full", "QuotaExceededError"); });
    toggle("动态", false);
    has(renderApp(), ["无法保存形象偏好"]);

    const bridge: DesktopPreferencesBridge = {
      get: vi.fn(async () => ({ backgroundRunning: true, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES } })),
      set: vi.fn(async (p) => ({
        backgroundRunning: p.backgroundRunning ?? true,
        notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, ...(p.notifications ?? {}) },
      })),
      onChange: vi.fn(() => () => {}),
    };
    vi.stubGlobal("window", { kuloDesktop: { preferences: bridge } });
    is(desktopPreferencesBridge(), bridge);
    has(renderApp(), ["后台运行"]);
    setLanguage("en");
    has(renderApp(), ["Desktop app", "Run in background", "System notifications"]);
  });

  it("previews appearance customization proposals and detects font availability", () => {
    has(ssr(<AppearanceCustomizationCard
      proposal={P.validateAppearanceCustomization({ name: "阅读外观", fonts: { chat: "Georgia" } })}
      expectedCurrent={null} onApply={vi.fn()} onCancel={vi.fn()} />),
      ["阅读外观", "浅色", "深色", "全局预览", "应用", "Georgia", "尚未确认可用性"], ["已应用"]);

    has(ssr(<AppearanceCustomizationCard proposal={P.validateAppearanceCustomization({})} historical onApply={vi.fn()} />),
      ["历史方案"], [">应用<"]);

    const sameCtx = { font: "", measureText: () => ({ width: 100 }) };
    const docMissing = { fonts: { check: () => true }, createElement: () => ({ getContext: () => sameCtx }) } as unknown as Document;
    is(detectAppearanceFont("Missing Font", docMissing), "fallback");
    is(detectAppearanceFont("system-ui", docMissing), "built-in");

    const diffCtx = { font: "", measureText: () => ({ width: diffCtx.font.includes("Georgia") ? 120 : 100 }) };
    const docAvail = { fonts: { check: () => true }, createElement: () => ({ getContext: () => diffCtx }) } as unknown as Document;
    is(detectAppearanceFont("Georgia", docAvail), "available");
    is(detectAppearanceFont("Georgia", {} as Document), "unknown");
  });
});
