import fs from "node:fs";
import path from "node:path";
import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Button } from "@heroui/react";
import { DEFAULT_IMAGE_TEST_PROMPT, IMAGE_MODEL_PRESETS, type CapabilitiesWorkspaceSnapshot, type ImageModelDiscovery, type MediaJob } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kuloRest } from "../../kulo-api";
import { ADD_IMAGE_PROMPT, IMAGE_ROUTING_PROMPT } from "./capability-views";
import { ImageCapabilitiesPanel, ImageTestModal } from "./image-capabilities-panel";
import {
  ImageCapabilityEditor, ImageCapabilityFields, SharedImageCapabilityEditor,
  applyImageModelPreset, createImageDraftConfig, imageConfigFromCapability,
  mergeImageGenerationParameters, reloadImageDraftConfiguration,
} from "./image-capability-editor";
import { ImageProviderPicker, prepareImageCandidateDraft, selectableImageCandidateIds } from "./image-provider-picker";
import { ImageRoutingEditor, moveImageRoutingRule } from "./image-routing-editor";

const presses = vi.hoisted(() => new Map<string, (() => void) | undefined>());
vi.mock("@heroui/react", async (orig) => {
  const actual = await orig<typeof import("@heroui/react")>();
  const Root = ({ isOpen, children }: { isOpen?: boolean; children?: ReactNode }) => (isOpen ? <div data-modal-open="true">{children}</div> : null);
  const Part = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Modal = Object.assign(Root, {
    Backdrop: Part,
    Container: Part,
    Header: Part,
    Body: Part,
    Footer: Part,
    CloseTrigger: () => null,
    Dialog: ({ children, ...r }: { children?: ReactNode; "aria-label"?: string }) => (
      <div role="dialog" aria-label={r["aria-label"]}>{children}</div>
    ),
    Heading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  });
  return {
    ...actual, Modal,
    Button: (props: ComponentProps<typeof Button>) => {
      const name = props["aria-label"] ?? (typeof props.children === "string" ? props.children : undefined);
      if (name) presses.set(name, props.onPress ? () => props.onPress!({} as never) : undefined);
      return <actual.Button {...props} />;
    },
  };
});

afterEach(() => {
  presses.clear();
  vi.restoreAllMocks();
});

const preset = IMAGE_MODEL_PRESETS.find((i) => i.modelId === "gpt-image-2.6-flare")!;
const draft = { name: preset.name, adapter: preset.adapter, baseUrl: preset.baseUrl, modelId: preset.modelId, imageProfile: preset.profile, defaults: preset.defaults };
const workspace: CapabilitiesWorkspaceSnapshot = {
  revision: 1, capabilities: [], connections: [], skills: [], skillRevision: 1, jobs: [], inputs: [],
  imageSetup: {
    providers: [
      { id: "google-api", name: "Google API", api: "google-generative-ai", baseUrl: "https://images.example.test/v1beta", authType: "api_key", authenticated: true, imageSupported: true },
      { id: "subscription", name: "ChatGPT", authType: "oauth", authenticated: true, imageSupported: false, reason: "此授权暂不支持生图" },
    ],
  },
};
const discovery: ImageModelDiscovery = {
  id: "discovery-a", clientId: "client-a", status: "partial", createdAt: 1,
  errors: [{ providerId: "offline", providerName: "离线服务", error: "无法连接" }],
  candidates: [
    { id: "candidate-a", providerId: "provider-a", providerName: "我的供应商", baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: preset.modelId, name: preset.name, alreadyAdded: false, imageProfile: preset.profile, evidence: "catalog" },
    { id: "candidate-added", providerId: "provider-a", providerName: "我的供应商", baseUrl: "https://example.test/v1", adapter: "openai-image", modelId: "gpt-image-2.5-flare", name: "已添加模型", alreadyAdded: true, evidence: "catalog" },
  ],
};

describe("image configuration UI and left workspace handoff", () => {
  it("builds draft configs, switches presets cleanly, normalizes parameter conflicts, and reloads stale revisions", () => {
    const next = createImageDraftConfig(workspace);
    expect(next).toMatchObject({ adapter: "gemini-image", credentialProviderId: "google-api", modelId: "gemini-nano-banana-2.1", allowTaskGeneration: true });
    expect(JSON.stringify(next)).not.toContain("apiKey");
    const proxyDraft = createImageDraftConfig({ ...workspace, imageSetup: { providers: [{ id: "p", name: "Proxy", api: "openai-completions", baseUrl: "https://proxy.example/v1", authType: "api_key", authenticated: true, imageSupported: true }] } });
    expect(proxyDraft).toMatchObject({ adapter: "openai-image", modelId: "", name: "" });

    const switched = applyImageModelPreset({ ...draft, name: "产品图", baseUrl: "https://proxy.test/v1" }, "gemini-nano-banana-2.1", true);
    expect(switched).toMatchObject({ name: "产品图", adapter: "gemini-image", baseUrl: "https://proxy.test/v1" });
    expect(applyImageModelPreset(switched, "unknown-model", true).imageProfile).toBeUndefined();

    expect(mergeImageGenerationParameters({ format: "gif", frameCount: 9, frameDurationMs: 200 }, { background: "transparent" })).toEqual({ format: "png", background: "transparent" });
    expect(mergeImageGenerationParameters({ format: "png", background: "transparent", count: 4 }, { format: "svg" })).toEqual({ format: "svg", background: "auto", count: 1 });

    const cap = { id: "image-one", name: "图片", connectionId: "media-one", kind: "image" as const, modelId: preset.modelId, formats: preset.profile.formats, supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true, maxOutputs: 1, revision: 7, status: "ready" as const, createdAt: 1, updatedAt: 1, imageProfile: preset.profile, defaults: preset.defaults };
    const wsWithCap = { ...workspace, capabilities: [cap], connections: [{ id: "media-one", name: "共享服务", adapter: "openai-image" as const, baseUrl: "https://example.test/v1", credentialProviderId: "api-key-provider", hasCredential: true, revision: 2 }] };
    const fromCap = imageConfigFromCapability(wsWithCap, cap);
    expect(fromCap).toMatchObject({ id: "image-one", expectedRevision: 7, credentialProviderId: "api-key-provider" });
    expect(reloadImageDraftConfiguration(wsWithCap, { id: "d1", clientId: "client-a", revision: 2, updatedAt: 2, config: { ...fromCap, expectedRevision: 1, name: "过期" } }).name).toBe("图片");
  });

  it("renders capability fields, enforces clientId ownership, validates candidates, and orders routing rules", async () => {
    const fieldsHtml = renderToStaticMarkup(<ImageCapabilityFields config={{ ...draft, defaults: { format: "gif", frameCount: 9, frameDurationMs: 200 } }} providers={workspace.imageSetup!.providers} apiKey="" onChange={vi.fn()} onApiKeyChange={vi.fn()} />);
    expect(fieldsHtml).toContain("图片尺寸");
    expect(fieldsHtml).toContain('type="password"');

    const foreign = { ...workspace, imageSetup: { ...workspace.imageSetup!, draft: { id: "d1", clientId: "client-b", revision: 1, config: draft, updatedAt: 1 }, discovery } };
    expect(renderToStaticMarkup(<ImageCapabilityEditor workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />)).toBe("");
    expect(renderToStaticMarkup(<ImageProviderPicker workspace={foreign} clientId="client-c" connected onChanged={vi.fn()} />)).not.toContain("我的供应商");

    const initial = { id: "shared", clientId: "client-a", revision: 1, config: draft, updatedAt: 1 };
    expect(renderToStaticMarkup(<SharedImageCapabilityEditor workspace={{ ...workspace, revision: 2 }} clientId="client-a" connected onChanged={vi.fn()} initial={initial} />)).toBe("");

    const candidate = { ...discovery.candidates[0]!, id: "needs-cfg", adapter: "custom-image" as const, name: "待确认模型", needsConfiguration: true, configurationReason: "确认协议" };
    const discWithCfg = { ...discovery, candidates: [...discovery.candidates, candidate] };
    expect(selectableImageCandidateIds(discWithCfg, [candidate.id, "candidate-a", "candidate-added"])).toEqual(["candidate-a"]);
    const pickerHtml = renderToStaticMarkup(<ImageProviderPicker workspace={{ ...workspace, imageSetup: { ...workspace.imageSetup!, discovery: discWithCfg } }} clientId="client-a" connected onChanged={vi.fn()} />);
    expect(pickerHtml).toContain('aria-label="配置待确认模型"');

    const draftRes = { id: "d-cfg", clientId: "client-a", revision: 1, config: draft, updatedAt: 2 };
    const update = vi.spyOn(kuloRest, "updateImageDraft").mockResolvedValue(draftRes);
    await expect(prepareImageCandidateDraft(workspace, "client-a", candidate)).resolves.toBe(draftRes);
    await expect(prepareImageCandidateDraft({ ...workspace, imageSetup: { providers: [], draft: draftRes } }, "client-a", candidate)).rejects.toThrow("保存或取消当前图像草稿");
    expect(update).toHaveBeenCalledOnce();

    const rules = ["one", "two", "three"].map((id) => ({ id, name: id, capabilityId: "m", enabled: true }));
    expect(moveImageRoutingRule(rules, "two", -1).map((r) => r.id)).toEqual(["two", "one", "three"]);
    expect(moveImageRoutingRule(rules, "three", 1)).toBe(rules);
    expect(renderToStaticMarkup(<ImageRoutingEditor workspace={{ ...workspace, imageRouting: { mode: "auto", preference: "balanced", instructions: "", rules: [{ id: "r1", name: "矢量图", capabilityId: "image-one", enabled: false }] } }} clientId="client-a" connected onChanged={vi.fn()} />)).toContain("由 Kulo 自动判断");
  });

  it("hands add/manage/routing actions from left table to conversation and renders ImageTestModal + wide table width contract", () => {
    const cap1 = { id: "image-one", name: "产品图", connectionId: "images", kind: "image" as const, modelId: preset.modelId, formats: ["png", "webp"] as ("png" | "webp")[], supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true, maxOutputs: 1, revision: 1, status: "unverified" as const, createdAt: 1, updatedAt: 1 };
    const multi: CapabilitiesWorkspaceSnapshot = {
      ...workspace,
      capabilities: [cap1, { ...cap1, id: "image-two", name: "海报图", isDefault: false, status: "ready" }],
      connections: [{ id: "images", name: "图片服务", adapter: "openai-image", hasCredential: true, revision: 1 }],
    };
    const onRequest = vi.fn();
    const html = renderToStaticMarkup(<ImageCapabilitiesPanel workspace={multi} clientId="client-one" target={{ kind: "capability", id: "image-one" }} connected loading={false} error={null} onRequest={onRequest} onRefresh={vi.fn()} />);
    expect(html).toContain("kulo-settings-table-content--wide");
    expect(html).toContain("生图 · 编辑");
    expect(html).toContain("PNG · WEBP");
    expect(html).toContain("调用规则");
    presses.get("添加图像模型")!();
    presses.get("管理产品图")!();
    presses.get("修改规则")!();
    expect(onRequest.mock.calls).toEqual([[undefined, ADD_IMAGE_PROMPT], [{ kind: "capability", id: "image-one" }], [undefined, IMAGE_ROUTING_PROMPT]]);

    const job: MediaJob = { id: "j1", operationId: "o1", capabilityId: "image-one", capabilityRevision: 1, connectionId: "images", adapter: "openai-image", modelId: preset.modelId, kind: "image", prompt: DEFAULT_IMAGE_TEST_PROMPT, inputAssetIds: [], format: "png", count: 1, source: { conversationId: 0, topicId: "root", setupClientId: "client-one" }, status: "completed", assets: [{ id: "a1", kind: "image", mimeType: "image/png", name: "cat-cone.png", size: 120, url: "/api/uploads/a1" }], createdAt: 10, updatedAt: 20 };
    const modalHtml = renderToStaticMarkup(<ImageTestModal capability={cap1} prompt={DEFAULT_IMAGE_TEST_PROMPT} onPromptChange={vi.fn()} job={job} submitting={false} disabled={false} onSubmit={vi.fn()} onClose={vi.fn()} onPreviewImage={vi.fn()} />);
    expect(modalHtml).toContain("试生成 · 产品图");
    expect(modalHtml).toContain("cat-cone.png");
    expect(modalHtml).toContain("重新生成");

    const kuloCss = fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8");
    expect(Number(/\.kulo-settings-table-content--wide,\s*\.kulo-skills-table-content\s*\{[^}]*min-width:\s*(\d+)px/.exec(kuloCss)?.[1])).toBe(640);
  });
});
