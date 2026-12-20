import "react";
import type { ComponentProps, KeyboardEvent, ReactNode } from "react";
import { Button, Input, Select, Switch, Tooltip } from "@heroui/react";
import type { ExternalClientConnection, KuloSettingsView } from "@kulo/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { kuloRest } from "../../kulo-api";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { makeSettings, makeTopic } from "../../../test/helpers/fixtures";
import { createReactHookHarness, findElements } from "../../../test/helpers/react-harness";
import { ConversationModelSettings } from "./conversation-model-settings";
import { TopicRow } from "./topic-row";

const harness = vi.hoisted(() => ({ current: null as ReturnType<typeof createReactHookHarness> | null }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { createReactHookHarness: create, mockReactModule } = await import("../../../test/helpers/react-harness");
  const h = create();
  harness.current = h;
  return { ...mockReactModule(actual, h), memo: (component: unknown) => component, useId: () => "topic-row-status",
    useLayoutEffect: () => {}, useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});
vi.mock("../../kulo-i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../kulo-i18n")>();
  return { ...actual, useI18n: () => ({ t: (zh: string) => zh, language: "zh" }), translate: (zh: string) => zh };
});
vi.mock("../settings/use-provider-catalog", () => ({
  useProviderCatalog: () => ({ providers: [], loading: false, error: undefined, refresh: vi.fn() }), }));
vi.mock("../settings/model-selection-fields", () => ({ ModelSelectionFields: () => null }));

const antigravityClients = (): Record<string, ExternalClientConnection> => ({ "antigravity:macmini": {
    id: "antigravity:macmini", kind: "antigravity", envId: "macmini", verifiedAt: 1, updatedAt: 1, models: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },], }, "antigravity:macbook": {
    id: "antigravity:macbook", kind: "antigravity", envId: "macbook", verifiedAt: 1, updatedAt: 1,
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"] }], },
});

function modelSettings(overrides: { model?: Partial<KuloSettingsView["blocks"]["model"]["value"]>;
  externalClients?: Record<string, ExternalClientConnection>;
} = {}): KuloSettingsView {
  const base = makeSettings({ externalClients: overrides.externalClients });
  return { ...base, blocks: { ...base.blocks, model: { revision: 3,
        hasApiKey: false,
        value: {
          baseUrl: "http://127.0.0.1:9/v1",
          apiMode: "openai-completions",
          defaultProvider: "api-openai",
          defaultModel: "gpt-5",
          thinkingLevel: "high",
          gatewayDisabled: true,
          customProviders: [
            { id: "api-openai", name: "OpenAI API", api: "openai-responses", baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-5", name: "GPT-5" }] },
            { id: "api-anthropic", name: "Claude API", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
          ],
          ...overrides.model,
        },
      },
    },
  } as unknown as KuloSettingsView;
}

const renderModelSettings = (settings: KuloSettingsView | null, showProcess = false, onShowProcessChange = vi.fn(), onChangeAssistant = vi.fn(), topic = makeTopic({ id: "topic-choice", conversationId: 23, assistantRevision: 5 })) => {
  harness.current!.reset();
  const tree = ConversationModelSettings({ settings, topic, onChangeAssistant, showProcess, onShowProcessChange });
  harness.current!.flushEffects();
  return tree;
};

describe("ConversationModelSettings", () => {
  beforeEach(() => {
    harness.current?.reset();
    vi.restoreAllMocks();
  });

  it("omits deprecated permission select, wires process switch, and distinguishes connected devices for a topic", () => {
    const onShowProcessChange = vi.fn();
    const emptyTree = renderModelSettings(modelSettings({ model: { defaultProvider: "", defaultModel: "", thinkingLevel: "medium", customProviders: [] } }), true, onShowProcessChange);
    expect(findElements<ComponentProps<typeof Select>>(emptyTree, Select)).toHaveLength(0);
    const sw = findElements<ComponentProps<typeof Switch>>(emptyTree, Switch)[0]!;
    expect(sw.props.isSelected).toBe(true);
    sw.props.onChange?.(false);
    expect(onShowProcessChange).toHaveBeenCalledWith(false);

    const agTree = renderModelSettings(modelSettings({
      externalClients: antigravityClients(),
      model: { mainBrain: { provider: "acp:antigravity", clientId: "antigravity:macmini", modelId: "gemini-4-neon", thinkingLevel: "xhigh" } },
    }));
    const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(agTree, ModelSelectionFields)[0]!;
    const ag = fields.props.groups.filter((g) => g.providerId.startsWith("client:antigravity:"));
    expect(ag.map(g => g.label)).toEqual(["Antigravity · macmini", "Antigravity · macbook"]);
    expect(ag[0]?.models.map((m) => m.id)).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(fields.props.providerId).toBe("client:antigravity:macmini");
    expect(fields.props.modelId).toBe("gemini-4-neon");
    expect(fields.props.thinkingLevel).toBe("xhigh");

    const tooltip = findElements<ComponentProps<typeof Tooltip>>(agTree, Tooltip)[0]!;
    expect(tooltip.props.delay).toBe(350);
    expect(findElements<ComponentProps<typeof Tooltip.Content>>(agTree, Tooltip.Content)[0]!.props.children).toBe("本话题使用 · Antigravity · macmini · Gemini 4 Neon · 超高");
    expect(findElements<ComponentProps<typeof Button>>(tooltip, Button)[0]!.props["aria-label"]).toBe("本话题使用 · Antigravity · macmini · Gemini 4 Neon · 超高");

    const nullTree = renderModelSettings(null);
    expect(findElements<ComponentProps<typeof Tooltip.Content>>(nullTree, Tooltip.Content)[0]!.props.children).toBe("本话题使用");
    expect(findElements<ComponentProps<typeof Button>>(nullTree, Button)[0]!.props["aria-label"]).toBe("本话题使用");
  });

  it("does not display another device as the active AI when the selected connection is gone", () => {
    const others = Object.values(antigravityClients()).filter(c => c.id !== "antigravity:macmini");
    const settings = modelSettings({ externalClients: Object.fromEntries(others.map(c => [c.id, c])) });
    const active = makeTopic({ assistant: {
      defaultModel: "", thinkingLevel: "high",
      mainBrain: { provider: "acp:antigravity", clientId: "antigravity:macmini", modelId: "gemini-4-neon", thinkingLevel: "high" },
    } });
    const tree = renderModelSettings(settings, false, vi.fn(), vi.fn(), active);
    const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(tree, ModelSelectionFields)[0]!.props;
    expect(fields.groups.find(g => g.providerId === "client:antigravity:macbook")?.label).toBe("Antigravity · macbook");
    expect(fields.providerId).toBe("");
    expect(findElements<ComponentProps<typeof Tooltip.Content>>(tree, Tooltip.Content)[0]!.props.children).toContain("连接已失效");
  });

  it("requires a device choice when an unbound topic model is available on two machines", () => {
    const save = vi.fn();
    const tree = renderModelSettings(modelSettings({
      externalClients: antigravityClients(),
      model: { mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "high" } },
    }), false, vi.fn(), save);
    const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(tree, ModelSelectionFields)[0]!.props;
    expect(fields.providerId).toBe("");
    expect(fields.missingSource).toBe("请选择设备");
    fields.onThinkingChange("low");
    fields.onModelChange("claude-opus-5-5");
    expect(save).not.toHaveBeenCalled();
  });

  it("saves the topic destination with its revision and no global settings, credentials or gateway data", async () => {
    const initial = modelSettings({ externalClients: antigravityClients() });
    const mainBrain = { provider: "acp:antigravity" as const, clientId: "antigravity:macmini", modelId: "gemini-4-neon", thinkingLevel: "high" };
    const active = makeTopic({ id: "topic-choice", conversationId: 23, assistantRevision: 5,
      assistant: { defaultModel: "", thinkingLevel: "high", mainBrain } });
    const save = vi.fn();
    const global = vi.spyOn(kuloRest, "saveSettingsBlock");
    const cases: Array<[(f: ComponentProps<typeof ModelSelectionFields>) => void, Record<string, unknown>]> = [
      [f => f.onProviderChange("client:antigravity:macbook"), { mainBrain: { ...mainBrain, clientId: "antigravity:macbook" } }],
      [f => f.onThinkingChange("xhigh"), { mainBrain: { ...mainBrain, thinkingLevel: "xhigh" } }],
      [f => f.onModelChange("claude-opus-5-5"), { mainBrain: { ...mainBrain, modelId: "claude-opus-5-5" } }],
      [f => f.onProviderChange("api-anthropic"), { defaultProvider: "api-anthropic", defaultModel: "claude-sonnet-4" }],
    ];
    for (const [idx, [act, expected]] of cases.entries()) {
      const tree = renderModelSettings(initial, false, vi.fn(), save, active);
      const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(tree, ModelSelectionFields)[0]!.props;
      expect(fields.providerId).toBe("client:antigravity:macmini");
      act(fields);
      await Promise.resolve();
      await Promise.resolve();
      expect(save).toHaveBeenNthCalledWith(idx + 1, "topic-choice", {
        assistant: expect.objectContaining(expected), expectedConversationId: 23, expectedAssistantRevision: 5,
      });
      expect(JSON.stringify(save.mock.calls[idx])).not.toMatch(/apiKey|baseUrl|customProviders|gatewayModels/);
    }
    expect(save.mock.calls[3]?.[1].assistant.mainBrain).toBeUndefined();
    expect(global).not.toHaveBeenCalled();
  });
});

describe("TopicRow inline rename IME guard", () => {
  const sampleTopic = makeTopic({ id: "topic-ime", title: "原话题名" });
  const keyEvent = (overrides: Partial<KeyboardEvent<HTMLInputElement>> & { isComposing?: boolean } = {}) => {
    const { isComposing = false, ...rest } = overrides;
    return { key: "Escape", keyCode: 27, nativeEvent: { isComposing }, stopPropagation: vi.fn(), preventDefault: vi.fn(), ...rest } as unknown as KeyboardEvent<HTMLInputElement>;
  };

  function renderRenaming(onPatch = vi.fn()) {
    const h = harness.current!;
    h.reset();
    h.cells.push(true, false, "新标题草稿", { current: null }, { current: null }, { current: false }, { current: false });
    const renderFn = TopicRow as unknown as (props: ComponentProps<typeof TopicRow>) => ReactNode;
    const tree = renderFn({ topic: sampleTopic, selected: false, attentionCount: 0, onSelect: vi.fn(), onPatch, onRequestDelete: vi.fn() });
    return findElements<ComponentProps<typeof Input>>(tree, Input)[0]!;
  }

  it("ignores Enter and Escape during IME preedit and commits or cancels once inactive", () => {
    const onPatch = vi.fn();
    const input = renderRenaming(onPatch);
    const composingEsc = keyEvent({ key: "Escape", keyCode: 27, isComposing: true });
    input.props.onKeyDown?.(composingEsc);
    expect(composingEsc.preventDefault).not.toHaveBeenCalled();
    input.props.onKeyDown?.(keyEvent({ key: "Escape", keyCode: 229 }));
    input.props.onKeyDown?.(keyEvent({ key: "Enter", keyCode: 229 }));
    input.props.onCompositionStart?.({} as never);
    input.props.onKeyDown?.(keyEvent({ key: "Escape", keyCode: 27 }));
    input.props.onKeyDown?.(keyEvent({ key: "Enter", keyCode: 13 }));
    expect(harness.current!.cells[0]).toBe(true);
    expect(onPatch).not.toHaveBeenCalled();

    input.props.onCompositionEnd?.({} as never);
    const commit = keyEvent({ key: "Enter", keyCode: 13 });
    input.props.onKeyDown?.(commit);
    expect(commit.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.current!.cells[0]).toBe(false);
    expect(onPatch).toHaveBeenCalledWith({ title: "新标题草稿" }, sampleTopic);

    const cancelPatch = vi.fn();
    const input2 = renderRenaming(cancelPatch);
    const esc = keyEvent({ key: "Escape", keyCode: 27 });
    input2.props.onKeyDown?.(esc);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.current!.cells[0]).toBe(false);
    expect(cancelPatch).not.toHaveBeenCalled();
  });
});
