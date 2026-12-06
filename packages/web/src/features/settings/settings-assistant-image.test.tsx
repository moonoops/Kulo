import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CapabilitiesWorkspaceSnapshot, MediaJob } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { EMPTY_SETTINGS_ASSISTANT, kuloRest } from "../../kulo-api";
import type { ImageAssistantRequest } from "./capability-views";
import type { ImageConfigurationCardProps } from "./image-provider-picker";
import { SettingsAssistantPanel } from "./settings-assistant-panel";
import type { SettingsAssistantControls } from "./use-settings-assistant";

const cards = vi.hoisted(() => new Map<string, ImageConfigurationCardProps>());
const press = vi.hoisted(() => new Map<string, () => unknown>());
const imageEffects = vi.hoisted(() => [] as Array<() => unknown>);

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, useEffect: (effect: Parameters<typeof actual.useEffect>[0],
      deps: Parameters<typeof actual.useEffect>[1]) => {
      if (effect.name === "consumeImageRequest") imageEffects.push(effect);
      return actual.useEffect(effect, deps);
    },
  };
});
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return { ...actual, Button: (props: ComponentProps<typeof actual.Button>) => {
      if (typeof props.children === "string" && props.onPress) press.set(props.children, props.onPress as () => unknown);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("./image-provider-picker", () => ({ ImageProviderPicker: (props: ImageConfigurationCardProps) => {
    cards.set("discovery", props);
    return <div data-image-discovery={props.workspace.imageSetup?.discovery?.id}>共享模型勾选卡片</div>;
  }, }));
vi.mock("./image-capability-editor", () => ({
  createImageDraftConfig: () => ({ name: "GPT Image", adapter: "openai-image", modelId: "gpt-image-2.6-flare" }),
  imageConfigFromCapability: (_ws: CapabilitiesWorkspaceSnapshot, cap: { id: string; name: string; modelId: string }) =>
    ({ id: cap.id, name: cap.name, adapter: "openai-image", modelId: cap.modelId }),
  ImageCapabilityEditor: (props: ImageConfigurationCardProps) => {
    cards.set("draft", props);
    return <div data-image-draft={props.workspace.imageSetup?.draft?.id}>共享图像配置表单</div>;
  }, }));
vi.mock("./image-routing-editor", () => ({ ImageRoutingEditor: () => <div>共享调用规则</div> }));

const settings = makeSettings({ blocks: { model: { value: { baseUrl: "http://127.0.0.1:9/v1",
  apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [] } } } });
const workspace: CapabilitiesWorkspaceSnapshot = {
  revision: 1, skillRevision: 1, capabilities: [], connections: [], skills: [], jobs: [], inputs: [],
  imageSetup: { providers: [],
    discovery: { id: "discovery-1", clientId: "tab-a", status: "ready", candidates: [], errors: [], createdAt: 10 } }, };
const makeControls = (o: Partial<SettingsAssistantControls> = {}): SettingsAssistantControls => ({
  draft: "保留对话草稿", setDraft: vi.fn(), clientId: "tab-a", appearance: "dark",
  attachments: [], enqueueFiles: vi.fn(), removeAttachment: vi.fn(), retryAttachment: vi.fn(), cancelAttachment: vi.fn(), restoreInput: vi.fn(),
  sending: false, switchingConversation: false, pendingActionId: null, unconfirmedSend: false, localAppearance: null,
  send: vi.fn(async () => {}), retrySend: vi.fn(async () => {}), subscribe: vi.fn(async () => {}),
  abort: vi.fn(async () => {}), createConversation: vi.fn(async () => true), selectConversation: vi.fn(async () => true),
  deleteConversation: vi.fn(async () => true), decide: vi.fn(async () => true), navigate: vi.fn(async () => {}),
  changeAppearance: vi.fn(), undoLocalAppearance: vi.fn(), ...o,
});
const render = (ws = workspace, ctrl = makeControls(), view: "image" | "video" = "image",
  onChanged = vi.fn(),
  opts: { connected?: boolean; busy?: boolean; active?: boolean; workspaceLoaded?: boolean; imageRequest?: ImageAssistantRequest; onImageRequestHandled?: (id: ImageAssistantRequest["id"]) =>
    void } = {}) =>
  renderToStaticMarkup(
    <SettingsAssistantPanel module="capabilities" agentName="Kulo" settings={settings} envs={[]}
      snapshot={{ ...EMPTY_SETTINGS_ASSISTANT,
        live: { ...EMPTY_SETTINGS_ASSISTANT.live, busy: opts.busy ?? false },
        messages: opts.active ? [{ id: 1, role: "user", text: "保留此前的配置请求" }] : [] }}
      loaded connected={opts.connected ?? true} error={null} controls={ctrl} capabilitiesWorkspace={opts.workspaceLoaded === false ? null : ws}
      capabilityView={view} onCapabilityInputsChanged={onChanged} imageRequest={opts.imageRequest} onImageRequestHandled={opts.onImageRequestHandled} />,
  );

beforeEach(() => {
  cards.clear();
  press.clear();
  imageEffects.length = 0;
  vi.restoreAllMocks();
});

describe("image configuration in the settings conversation", () => {
  it("acknowledges imageRequest once, defers while unavailable, and opens discovery/draft from right shortcuts",
    async () => {
    let pending: ImageAssistantRequest | undefined = { id: 12, action: "configure" };
    const calls: string[] = [];
    const update = vi.spyOn(kuloRest, "updateImageDraft").mockImplementation(async ({ clientId, config }) => {
      calls.push("prepare");
      return { id: "draft-1", clientId, config, revision: 1, updatedAt: 20 };
    });
    const onHandled = vi.fn((id: string | number) => {
      calls.push("handled");
      if (pending?.id === id) pending = undefined;
    });
    const onChanged = vi.fn();
    render({ ...workspace, imageSetup: { providers: [] } }, makeControls(), "image", onChanged,
      { connected: false, imageRequest: pending, onImageRequestHandled: onHandled });
    imageEffects.pop()!();
    expect(onHandled).not.toHaveBeenCalled();

    render({ ...workspace, imageSetup: { providers: [] } }, makeControls(), "image", onChanged,
      { imageRequest: pending, onImageRequestHandled: onHandled });
    const consume = imageEffects.pop()!;
    consume();
    consume();
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(calls).toEqual(["handled", "prepare"]);
    expect(update).toHaveBeenCalledOnce();

    const search = vi.spyOn(kuloRest, "discoverImageModels").mockResolvedValue(workspace.imageSetup!.discovery!);
    const ctrl = makeControls();
    const onChanged2 = vi.fn();
    render({ ...workspace, imageSetup: { providers: [] } }, ctrl, "image", onChanged2);
    press.get("从已有供应商添加")!();
    await vi.waitFor(() => expect(onChanged2).toHaveBeenCalledOnce());
    expect(search).toHaveBeenCalledWith("tab-a");
    expect(ctrl.send).not.toHaveBeenCalled();
  });

  it("scopes cards by clientId and recency, passes disabled state, and avoids pinning stale test images",
    () => {
    expect(render()).toContain('data-image-discovery="discovery-1"');
    expect(render(workspace, makeControls({ clientId: "tab-b" }))).not.toContain("共享模型勾选卡片");
    expect(render(workspace, makeControls(), "video")).not.toContain("共享模型勾选卡片");

    const newerDraft = { ...workspace,
      imageSetup: { ...workspace.imageSetup!,
        draft: { id: "draft-new", clientId: "tab-a", revision: 4,
          config: { name: "Banana", adapter: "gemini-image" as const, modelId: "gemini" }, updatedAt: 20 } } };
    expect(render(newerDraft)).toContain('data-image-draft="draft-new"');
    const olderDraft = { ...workspace,
      imageSetup: { ...workspace.imageSetup!,
        draft: { id: "draft-old", clientId: "tab-a", revision: 4,
          config: { name: "Banana", adapter: "gemini-image" as const, modelId: "gemini" }, updatedAt: 5 } } };
    expect(render(olderDraft)).toContain('data-image-discovery="discovery-1"');
    const foreignDraft = { ...workspace,
      imageSetup: { ...workspace.imageSetup!,
        draft: { id: "draft-b", clientId: "tab-b", revision: 4,
          config: { name: "Other", adapter: "gemini-image" as const, modelId: "gemini" }, updatedAt: 100 } } };
    expect(render(foreignDraft)).toContain('data-image-discovery="discovery-1"');

    render(workspace, makeControls({ sending: true }));
    expect(cards.get("discovery")?.disabled).toBe(true);

    const job: MediaJob = { id: "j1", operationId: "j1", capabilityId: "c1", capabilityRevision: 1,
      connectionId: "k1", adapter: "openai-image", modelId: "gpt-image", kind: "image", prompt: "cat", inputAssetIds: [], format: "png", count: 1, source: { conversationId: 1,
        topicId: "t", setupClientId: "tab-a" }, status: "completed", assets: [{ id: "a1",
          kind: "image",
          mimeType: "image/png", name: "a1.png", size: 100, url: "/api/uploads/a1" }], createdAt: 20, updatedAt: 20 };
    const html = render({ ...workspace, imageSetup: { providers: [] }, jobs: [job] },
      makeControls(), "image",
      vi.fn(), { active: true, busy: true });
    expect(html).toContain("保留此前的配置请求");
    expect(html).not.toContain("a1.png");
  });
});
