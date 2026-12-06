import fs from "node:fs";
import path from "node:path";
import type { ComponentProps, ReactNode } from "react";
import type { Button } from "@heroui/react";
import { DEFAULT_IMAGE_TEST_PROMPT, IMAGE_MODEL_PRESETS, validateAppearanceCustomization,
  type CapabilitiesWorkspaceSnapshot, type ImageModelDiscovery, type MediaJob, } from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectContains, expectLacks, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import * as preferences from "../../components/cat-preferences";
import { kuloRest } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import { AppearanceCustomizationCard, detectAppearanceFont } from "./appearance-customization-card";
import { AppearanceModule } from "./appearance-module";
import { ADD_IMAGE_PROMPT, IMAGE_ROUTING_PROMPT } from "./capability-views";
import { DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktopPreferencesBridge, type DesktopPreferencesBridge} from "./desktop-preferences";
import { ImageCapabilitiesPanel, ImageTestModal } from "./image-capabilities-panel";
import { ImageCapabilityEditor, ImageCapabilityFields, SharedImageCapabilityEditor, applyImageModelPreset,
  createImageDraftConfig, imageConfigFromCapability, mergeImageGenerationParameters, reloadImageDraftConfiguration,
} from "./image-capability-editor";
import { ImageProviderPicker, prepareImageCandidateDraft, selectableImageCandidateIds } from "./image-provider-picker";
import { ImageRoutingEditor, moveImageRoutingRule } from "./image-routing-editor";

const { presses, switchControls } = vi.hoisted(() => ({ presses: new Map<string, (() => void) | undefined>(),
  switchControls: new Map<string, { onChange?: (selected: boolean) => void; isSelected?: boolean }>(), }));

vi.mock("@heroui/react", async (orig) => {
  const actual = await orig<typeof import("@heroui/react")>();
  const { createElement } = await import("react");
  const Root = ({ isOpen, children }: { isOpen?: boolean; children?: ReactNode }) =>
    isOpen ? <div data-modal-open="true">{children}</div> : null;
  const Part = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Modal = Object.assign(Root, { Backdrop: Part, Container: Part, Header: Part, Body: Part, Footer: Part,
    CloseTrigger: () => null, Dialog: ({ children, ...r }: { children?: ReactNode; "aria-label"?: string }) => (
      <div role="dialog" aria-label={r["aria-label"]}> {children}
      </div>), Heading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>, });
  const Switch = Object.assign((props: ComponentProps<typeof actual.Switch>) => {
      switchControls.set(props["aria-label"] ?? "", props);
      return createElement(actual.Switch, props);
    }, actual.Switch,);
  return { ...actual, Modal, Switch, Button: (props: ComponentProps<typeof Button>) => {
      const name = props["aria-label"] ?? (typeof props.children === "string" ? props.children : undefined);
      if (name) presses.set(name, props.onPress ? () => props.onPress!({} as never) : undefined);
      return <actual.Button {...props} />;
    },
  };
});

afterEach(() => {
  presses.clear();
  switchControls.clear();
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("image configuration UI and left workspace handoff", () => {
  const preset = IMAGE_MODEL_PRESETS.find((i) => i.modelId === "gpt-image-2.6-flare")!;
  const draft = { name: preset.name, adapter: preset.adapter, baseUrl: preset.baseUrl, modelId: preset.modelId,
    imageProfile: preset.profile, defaults: preset.defaults,
  };
  const workspace: CapabilitiesWorkspaceSnapshot = {
    revision: 1, capabilities: [], connections: [], skills: [], skillRevision: 1, jobs: [], inputs: [], imageSetup: {
      providers: [{ id: "google-api", name: "Google API", api: "google-generative-ai",
          baseUrl: "https://images.example.test/v1beta", authType: "api_key",
          authenticated: true, imageSupported: true, },
        { id: "subscription", name: "ChatGPT", authType: "oauth", authenticated: true, imageSupported: false, reason: "此授权暂不支持生图"},
      ], },
  };
  const discovery: ImageModelDiscovery = { id: "discovery-a", clientId: "client-a", status: "partial", createdAt: 1,
    errors: [{ providerId: "offline", providerName: "离线服务", error: "无法连接" }], candidates: [{
        id: "candidate-a", providerId: "provider-a", providerName: "我的供应商",
        baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: preset.modelId,
        name: preset.name, alreadyAdded: false, imageProfile: preset.profile, evidence: "catalog", }, {
        id: "candidate-added", providerId: "provider-a", providerName: "我的供应商",
        baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: "gpt-image-2.5-flare",
        name: "已添加模型", alreadyAdded: true, evidence: "catalog", },],
  };

  it("builds draft configs, switches presets cleanly, normalizes parameter conflicts, and reloads stale revisions", () => {
    const next = createImageDraftConfig(workspace);
    expect(next).toMatchObject({ adapter: "gemini-image", credentialProviderId: "google-api",
      modelId: "gemini-nano-banana-2.1", allowTaskGeneration: true,
    });
    expect(JSON.stringify(next)).not.toContain("apiKey");
    const proxyDraft = createImageDraftConfig({ ...workspace, imageSetup: { providers: [{
          id: "p", name: "Proxy", api: "openai-completions", baseUrl: "https://proxy.example/v1",
          authType: "api_key", authenticated: true, imageSupported: true, }], },
    });
    expect(proxyDraft).toMatchObject({ adapter: "openai-image", modelId: "", name: "" });

    const switched = applyImageModelPreset({ ...draft, name: "产品图", baseUrl: "https://proxy.test/v1" }, "gemini-nano-banana-2.1", true);
    expect(switched).toMatchObject({ name: "产品图", adapter: "gemini-image", baseUrl: "https://proxy.test/v1" });
    expect(applyImageModelPreset(switched, "unknown-model", true).imageProfile).toBeUndefined();

    expect(mergeImageGenerationParameters({ format: "gif", frameCount: 9, frameDurationMs: 200 }, { background: "transparent" }))
      .toEqual({ format: "png", background: "transparent" });
    expect(mergeImageGenerationParameters({ format: "png", background: "transparent", count: 4 }, { format: "svg" }))
      .toEqual({ format: "svg", background: "auto", count: 1 });

    const cap = { id: "image-one", name: "图片", connectionId: "media-one", kind: "image" as const,
      modelId: preset.modelId, formats: preset.profile.formats, supportsEdit: true, enabled: true,
      isDefault: true, allowTaskGeneration: true, maxOutputs: 1, revision: 7, status: "ready" as const,
      createdAt: 1, updatedAt: 1, imageProfile: preset.profile, defaults: preset.defaults,
    };
    const wsWithCap = { ...workspace, capabilities: [cap], connections: [{
        id: "media-one", name: "共享服务", adapter: "openai-image" as const,
        baseUrl: "https://example.test/v1", credentialProviderId: "api-key-provider",
        hasCredential: true, revision: 2, }],
    };
    const fromCap = imageConfigFromCapability(wsWithCap, cap);
    expect(fromCap).toMatchObject({ id: "image-one", expectedRevision: 7, credentialProviderId: "api-key-provider" });
    expect(reloadImageDraftConfiguration(wsWithCap, {
        id: "d1", clientId: "client-a", revision: 2, updatedAt: 2, config: { ...fromCap, expectedRevision: 1, name: "过期" },
      }).name,).toBe("图片");
  });

  it("renders capability fields, enforces clientId ownership, validates candidates, and orders routing rules", async () => {
    const fieldsHtml = ssr(<ImageCapabilityFields
        config={{ ...draft, defaults: { format: "gif", frameCount: 9, frameDurationMs: 200 } }}
        providers={workspace.imageSetup!.providers} apiKey="" onChange={vi.fn()} onApiKeyChange={vi.fn()} />,);
    expectContains(fieldsHtml, "图片尺寸", 'type="password"');

    const foreign = { ...workspace,
      imageSetup: { ...workspace.imageSetup!, draft: { id: "d1", clientId: "client-b", revision: 1, config: draft, updatedAt: 1 }, discovery },
    };
    expect(ssr(<ImageCapabilityEditor workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />)).toBe("");
    expect(ssr(<ImageProviderPicker workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />)).not.toContain("我的供应商");

    const initial = { id: "shared", clientId: "client-a", revision: 1, config: draft, updatedAt: 1 };
    expect(ssr(<SharedImageCapabilityEditor workspace={{ ...workspace, revision: 2 }} clientId="client-a" connected onChanged={vi.fn()} initial={initial} />))
      .toBe("");

    const candidate = { ...discovery.candidates[0]!, id: "needs-cfg", adapter: "custom-image" as const,
      name: "待确认模型", needsConfiguration: true, configurationReason: "确认协议",
    };
    const discWithCfg = { ...discovery, candidates: [...discovery.candidates, candidate] };
    expect(selectableImageCandidateIds(discWithCfg, [candidate.id, "candidate-a", "candidate-added"])).toEqual(["candidate-a"]);
    const pickerHtml = ssr(<ImageProviderPicker
        workspace={{ ...workspace, imageSetup: { ...workspace.imageSetup!, discovery: discWithCfg } }} clientId="client-a"
        connected onChanged={vi.fn()} />,);
    expect(pickerHtml).toContain('aria-label="配置待确认模型"');

    const draftRes = { id: "d-cfg", clientId: "client-a", revision: 1, config: draft, updatedAt: 2 };
    const update = vi.spyOn(kuloRest, "updateImageDraft").mockResolvedValue(draftRes);
    await expect(prepareImageCandidateDraft(workspace, "client-a", candidate)).resolves.toBe(draftRes);
    await expect(prepareImageCandidateDraft({ ...workspace, imageSetup: { providers: [], draft: draftRes } }, "client-a", candidate))
      .rejects.toThrow("保存或取消当前图像草稿");
    expect(update).toHaveBeenCalledOnce();

    const rules = ["one", "two", "three"].map((id) => ({ id, name: id, capabilityId: "m", enabled: true }));
    expect(moveImageRoutingRule(rules, "two", -1).map((r) => r.id)).toEqual(["two", "one", "three"]);
    expect(moveImageRoutingRule(rules, "three", 1)).toBe(rules);
    expect(ssr(<ImageRoutingEditor workspace={{
            ...workspace, imageRouting: { mode: "auto", preference: "balanced", instructions: "",
              rules: [{ id: "r1", name: "矢量图", capabilityId: "image-one", enabled: false }], }, }} clientId="client-a"
          connected onChanged={vi.fn()} />,),).toContain("由 Kulo 自动判断");
  });

  it("hands add/manage/routing actions from left table to conversation and renders ImageTestModal + wide table width contract", () => {
    const cap1 = { id: "image-one", name: "产品图", connectionId: "images", kind: "image" as const,
      modelId: preset.modelId, formats: ["png", "webp"] as ("png" | "webp")[],
      supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true,
      maxOutputs: 1, revision: 1, status: "unverified" as const, createdAt: 1, updatedAt: 1,
    };
    const multi: CapabilitiesWorkspaceSnapshot = { ...workspace,
      capabilities: [cap1, { ...cap1, id: "image-two", name: "海报图", isDefault: false, status: "ready" }],
      connections: [{ id: "images", name: "图片服务", adapter: "openai-image", hasCredential: true, revision: 1 }],
    };
    const onRequest = vi.fn();
    const html = ssr(<ImageCapabilitiesPanel workspace={multi} clientId="client-one"
        target={{ kind: "capability", id: "image-one" }} connected loading={false} error={null} onRequest={onRequest}
        onRefresh={vi.fn()} />,);
    expectContains(html, "kulo-settings-table-content--wide", "生图 · 编辑", "PNG · WEBP", "调用规则");
    presses.get("添加图像模型")!();
    presses.get("管理产品图")!();
    presses.get("修改规则")!();
    expect(onRequest.mock.calls).toEqual([[undefined, ADD_IMAGE_PROMPT], [{ kind: "capability", id: "image-one" }],
      [undefined, IMAGE_ROUTING_PROMPT],
    ]);

    const job: MediaJob = {
      id: "j1", operationId: "o1", capabilityId: "image-one", capabilityRevision: 1,
      connectionId: "images", adapter: "openai-image", modelId: preset.modelId, kind: "image",
      prompt: DEFAULT_IMAGE_TEST_PROMPT, inputAssetIds: [], format: "png", count: 1,
      source: { conversationId: 0, topicId: "root", setupClientId: "client-one" },
      status: "completed",
      assets: [{ id: "a1", kind: "image", mimeType: "image/png", name: "cat-cone.png", size: 120, url: "/api/uploads/a1" }],
      createdAt: 10, updatedAt: 20,
    };
    const modalHtml = ssr(
      <ImageTestModal
        capability={cap1}
        prompt={DEFAULT_IMAGE_TEST_PROMPT}
        onPromptChange={vi.fn()}
        job={job}
        submitting={false}
        disabled={false}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
        onPreviewImage={vi.fn()}
      />,
    );
    expectContains(modalHtml, "试生成 · 产品图", "cat-cone.png", "重新生成");

    const kuloCss = fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8");
    expect(Number(/\.kulo-settings-table-content--wide,\s*\.kulo-skills-table-content\s*\{[^}]*min-width:\s*(\d+)px/.exec(kuloCss)?.[1])).toBe(640);
  });
});

describe("Kulo appearance, desktop preferences UI, and review card", () => {
  let data: Map<string, string>;
  let setItem: ReturnType<typeof vi.fn<(key: string, value: string) => void>>;

  beforeEach(() => {
    data = new Map();
    setItem = vi.fn((key: string, value: string) => {
      data.set(key, value);
    });
    vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem });
    preferences.saveCatPreferences({ appearance: "auto", animated: true });
    vi.spyOn(preferences, "useCatPreferences").mockImplementation(preferences.getCatPreferences);
    switchControls.clear();
  });

  const renderApp = () => ssr(<AppearanceModule />);
  const toggle = (label: string, selected: boolean) => {
    const control = switchControls.get(label);
    expect(control?.onChange).toBeTypeOf("function");
    control!.onChange!(selected);
  };

  it("exposes appearance, motion, and notification switches and updates cat preferences safely", () => {
    const html = renderApp();
    expect(html).toContain('aria-label="Kulo 形象偏好"');
    expect(html).not.toContain("桌面客户端");
    expect(switchControls.get("自动切换形象")?.isSelected).toBe(true);
    expect(switchControls.get("动态")?.isSelected).toBe(true);
    expect(switchControls.get("系统通知")?.isSelected).toBe(true);
    expect(switchControls.get("提示音")?.isSelected).toBe(false);
    expect(switchControls.get("应用角标")?.isSelected).toBe(true);
    expect(html.match(/role="switch"/g)).toHaveLength(5);

    preferences.saveCatPreferences({ appearance: "hat-scarf", animated: true });
    renderApp();
    toggle("动态", false);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "hat-scarf", animated: false, error: null });

    toggle("自动切换形象", true);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "auto", animated: false, error: null });

    renderApp();
    vi.stubGlobal("document", { querySelector: vi.fn(() => ({ getAttribute: () => "programmer" })) });
    toggle("自动切换形象", false);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "programmer", animated: false, error: null });

    for (const displayed of [null, "../unknown.webp", "auto"]) {
      preferences.saveCatPreferences({ appearance: "auto", animated: true });
      renderApp();
      vi.stubGlobal("document", { querySelector: () => (displayed === null ? null : { getAttribute: () => displayed }) });
      toggle("自动切换形象", false);
      expect(preferences.getCatPreferences()).toEqual({ appearance: "sunglasses", animated: true, error: null });
    }
  });

  it("reports storage read/write errors and renders desktop preferences when Electron bridge exists", () => {
    vi.mocked(preferences.useCatPreferences).mockReturnValueOnce({ appearance: "auto", animated: true, error: "read" });
    expect(renderApp()).toContain("无法读取形象偏好");

    renderApp();
    setItem.mockImplementationOnce(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    toggle("动态", false);
    expect(renderApp()).toContain("无法保存形象偏好");

    const bridge: DesktopPreferencesBridge = {
      get: vi.fn(async () => ({ backgroundRunning: true, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES } })),
      set: vi.fn(async (p) => ({
        backgroundRunning: p.backgroundRunning ?? true,
        notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, ...(p.notifications ?? {}) },
      })),
      onChange: vi.fn(() => () => {}),
    };
    vi.stubGlobal("window", { kuloDesktop: { preferences: bridge } });
    expect(desktopPreferencesBridge()).toBe(bridge);
    expect(renderApp()).toContain("后台运行");
    setLanguage("en");
    expectContains(renderApp(), "Desktop app", "Run in background", "System notifications");
  });

  it("previews appearance customization proposals and detects font availability", () => {
    const html = ssr(
      <AppearanceCustomizationCard
        proposal={validateAppearanceCustomization({ name: "阅读外观", fonts: { chat: "Georgia" } })}
        expectedCurrent={null}
        onApply={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expectContains(html, "阅读外观", "浅色", "深色", "全局预览", "应用", "Georgia", "尚未确认可用性");
    expectLacks(html, "已应用");

    const historical = ssr(<AppearanceCustomizationCard proposal={validateAppearanceCustomization({})} historical onApply={vi.fn()} />);
    expect(historical).toContain("历史方案");
    expect(historical).not.toContain(">应用<");

    const sameCtx = { font: "", measureText: () => ({ width: 100 }) };
    const docMissing = { fonts: { check: () => true }, createElement: () => ({ getContext: () => sameCtx }) } as unknown as Document;
    expect(detectAppearanceFont("Missing Font", docMissing)).toBe("fallback");
    expect(detectAppearanceFont("system-ui", docMissing)).toBe("built-in");

    const diffCtx = { font: "", measureText: () => ({ width: diffCtx.font.includes("Georgia") ? 120 : 100 }) };
    const docAvail = { fonts: { check: () => true }, createElement: () => ({ getContext: () => diffCtx }) } as unknown as Document;
    expect(detectAppearanceFont("Georgia", docAvail)).toBe("available");
    expect(detectAppearanceFont("Georgia", {} as Document)).toBe("unknown");
  });
});
