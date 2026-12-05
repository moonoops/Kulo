import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button, Select, Switch, Tooltip } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutorSlotsConfig, ExternalClientConnection, KuloSettingsView } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { ConversationModelSettings } from "./conversation-model-settings";

const hooks = vi.hoisted(() => ({ cells: [] as unknown[], cursor: 0, effects: [] as Array<() => void> }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = typeof initial === "function" ? initial() : initial;
      return [hooks.cells[index], (value: unknown) => { hooks.cells[index] = typeof value === "function" ? value(hooks.cells[index]) : value; }];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = { current: initial };
      return hooks.cells[index];
    },
    useMemo: (factory: () => unknown) => factory(),
    useEffect: (effect: () => void | (() => void), dependencies: readonly unknown[] = []) => {
      const index = hooks.cursor++;
      const previous = hooks.cells[index] as { dependencies: readonly unknown[]; cleanup?: () => void } | undefined;
      if (!previous || dependencies.some((value, key) => !Object.is(value, previous.dependencies[key]))) {
        hooks.effects.push(() => {
          previous?.cleanup?.();
          hooks.cells[index] = { dependencies, cleanup: effect() };
        });
      }
    },
  };
});
vi.mock("../../kulo-i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../kulo-i18n")>();
  return { ...actual, useI18n: () => ({ t: (zh: string) => zh, language: "zh" }), translate: (zh: string) => zh };
});
vi.mock("../settings/use-provider-catalog", () => ({
  useProviderCatalog: () => ({ providers: [], loading: false, error: undefined, refresh: vi.fn() }),
}));
vi.mock("../settings/model-selection-fields", () => ({ ModelSelectionFields: () => null }));

const baseExecutor: ExecutorSlotsConfig = {
  maxConcurrentWorkers: 3,
  maxSubagentsPerTicket: 4,
  paused: false,
  watchdogMinutes: 5,
  completedTaskDisplayHours: 3,
  autoArchiveEnabled: true,
  autoArchiveDays: 7,
};

function antigravityClients(): Record<string, ExternalClientConnection> {
  return {
    "antigravity:macmini": {
      id: "antigravity:macmini",
      kind: "antigravity",
      envId: "macmini",
      verifiedAt: 1,
      updatedAt: 1,
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
      ],
    },
    "antigravity:macbook": {
      id: "antigravity:macbook",
      kind: "antigravity",
      envId: "macbook",
      verifiedAt: 1,
      updatedAt: 1,
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"] },
      ],
    },
  };
}

function makeSettings(
  overrides: {
    executor?: ExecutorSlotsConfig;
    rev?: number;
    model?: Partial<KuloSettingsView["blocks"]["model"]["value"]>;
    externalClients?: Record<string, ExternalClientConnection>;
  } = {},
): KuloSettingsView {
  const rev = overrides.rev ?? 2;
  return {
    globalRevision: rev,
    ...(overrides.externalClients ? { externalClients: overrides.externalClients } : {}),
    blocks: {
      executor: { revision: rev, value: overrides.executor ?? baseExecutor },
      model: {
        revision: 3,
        hasApiKey: false,
        value: {
          baseUrl: "http://127.0.0.1:9/v1",
          apiMode: "openai-completions",
          defaultProvider: "api-openai",
          defaultModel: "gpt-5",
          thinkingLevel: "high",
          gatewayDisabled: true,
          customProviders: [
            {
              id: "api-openai",
              name: "OpenAI API",
              api: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              models: [{ id: "gpt-5", name: "GPT-5" }],
            },
            {
              id: "api-anthropic",
              name: "Claude API",
              api: "anthropic-messages",
              baseUrl: "https://api.anthropic.com",
              models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
            },
          ],
          ...overrides.model,
        },
      },
    },
  } as unknown as KuloSettingsView;
}

function findElements<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  const results: ReactElement<P>[] = [];
  function visit(value: ReactNode) {
    for (const node of Array.isArray(value) ? value : [value]) {
      if (Array.isArray(node)) { visit(node); continue; }
      if (!isValidElement<{ children?: ReactNode }>(node)) continue;
      if (node.type === type) results.push(node as ReactElement<P>);
      visit(node.props.children);
    }
  }
  visit(tree);
  return results;
}

describe("ConversationModelSettings popover", () => {
  beforeEach(() => {
    hooks.cells = [];
    hooks.cursor = 0;
    hooks.effects = [];
    vi.restoreAllMocks();
  });

  it("omits the deprecated execution permission selector and keeps the execution process switch", () => {
    const onShowProcessChange = vi.fn();
    const tree = ConversationModelSettings({
      settings: makeSettings({ model: { defaultProvider: "", defaultModel: "", thinkingLevel: "medium", customProviders: [] } }),
      onSettingsUpdated: vi.fn(),
      showProcess: true,
      onShowProcessChange,
    });
    for (const effect of hooks.effects) effect();

    expect(findElements<ComponentProps<typeof Select>>(tree, Select)).toHaveLength(0);
    const processSwitch = findElements<ComponentProps<typeof Switch>>(tree, Switch)[0]!;
    expect(processSwitch.props.isSelected).toBe(true);
    processSwitch.props.onChange?.(false);
    expect(onShowProcessChange).toHaveBeenCalledWith(false);
  });

  it("lists unified Antigravity when Antigravity external clients are connected", () => {
    const tree = ConversationModelSettings({
      settings: makeSettings({ externalClients: antigravityClients() }),
      onSettingsUpdated: vi.fn(),
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });

    const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(tree, ModelSelectionFields)[0]!;
    const agGroups = fields.props.groups.filter((g) => g.providerId === "acp:antigravity");
    expect(agGroups).toHaveLength(1);
    expect(agGroups[0]?.label).toBe("Antigravity");
    expect(agGroups[0]?.models.map((m) => m.id)).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(agGroups[0]?.models[0]?.supportedThinkingLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(fields.props.providerId).toBe("api-openai");
    expect(fields.props.modelId).toBe("gpt-5");
    expect(fields.props.thinkingLevel).toBe("high");
  });

  it("displays active mainBrain (Antigravity / gemini-4-neon / xhigh) instead of stale defaultProvider", () => {
    const tree = ConversationModelSettings({
      settings: makeSettings({
        externalClients: antigravityClients(),
        model: {
          defaultProvider: "api-openai",
          defaultModel: "gpt-5",
          thinkingLevel: "high",
          mainBrain: {
            provider: "acp:antigravity",
            modelId: "gemini-4-neon",
            thinkingLevel: "xhigh",
          },
        },
      }),
      onSettingsUpdated: vi.fn(),
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });

    const fields = findElements<ComponentProps<typeof ModelSelectionFields>>(tree, ModelSelectionFields)[0]!;
    expect(fields.props.providerId).toBe("acp:antigravity");
    expect(fields.props.modelId).toBe("gemini-4-neon");
    expect(fields.props.thinkingLevel).toBe("xhigh");
  });

  it("saves mainBrain without modifying defaultProvider/defaultModel, and clears mainBrain with null on switch back to API", async () => {
    const initial = makeSettings({ externalClients: antigravityClients() });
    const afterAg = makeSettings({
      externalClients: antigravityClients(),
      model: {
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "high" },
      },
    });
    const afterApi = makeSettings({ externalClients: antigravityClients() });

    const saveSpy = vi.spyOn(kuloRest, "saveSettingsBlock")
      .mockResolvedValueOnce({ settings: afterAg, summary: "ok" })
      .mockResolvedValueOnce({ settings: afterAg, summary: "ok" })
      .mockResolvedValueOnce({ settings: afterAg, summary: "ok" })
      .mockResolvedValueOnce({ settings: afterApi, summary: "ok" });
    const onSettingsUpdated = vi.fn();

    // 1. Select Antigravity from API provider
    const tree1 = ConversationModelSettings({
      settings: initial,
      onSettingsUpdated,
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });
    const fields1 = findElements<ComponentProps<typeof ModelSelectionFields>>(tree1, ModelSelectionFields)[0]!;
    fields1.props.onProviderChange("acp:antigravity");
    await Promise.resolve();
    await Promise.resolve();

    expect(saveSpy).toHaveBeenNthCalledWith(
      1,
      "model",
      3,
      expect.objectContaining({
        defaultProvider: "api-openai",
        defaultModel: "gpt-5",
        thinkingLevel: "high",
        mainBrain: {
          provider: "acp:antigravity",
          modelId: "gemini-4-neon",
          thinkingLevel: "high",
        },
      }),
    );

    // 2. Update thinkingLevel while mainBrain is active
    hooks.cells = [];
    hooks.cursor = 0;
    const tree2 = ConversationModelSettings({
      settings: afterAg,
      onSettingsUpdated,
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });
    const fields2 = findElements<ComponentProps<typeof ModelSelectionFields>>(tree2, ModelSelectionFields)[0]!;
    fields2.props.onThinkingChange("xhigh");
    await Promise.resolve();
    await Promise.resolve();

    expect(saveSpy).toHaveBeenNthCalledWith(
      2,
      "model",
      3,
      expect.objectContaining({
        defaultProvider: "api-openai",
        defaultModel: "gpt-5",
        thinkingLevel: "high",
        mainBrain: {
          provider: "acp:antigravity",
          modelId: "gemini-4-neon",
          thinkingLevel: "xhigh",
        },
      }),
    );

    // 3. Update model while mainBrain is active
    hooks.cells = [];
    hooks.cursor = 0;
    const tree3 = ConversationModelSettings({
      settings: afterAg,
      onSettingsUpdated,
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });
    const fields3 = findElements<ComponentProps<typeof ModelSelectionFields>>(tree3, ModelSelectionFields)[0]!;
    fields3.props.onModelChange("claude-opus-5-5");
    await Promise.resolve();
    await Promise.resolve();

    expect(saveSpy).toHaveBeenNthCalledWith(
      3,
      "model",
      3,
      expect.objectContaining({
        defaultProvider: "api-openai",
        defaultModel: "gpt-5",
        thinkingLevel: "high",
        mainBrain: {
          provider: "acp:antigravity",
          modelId: "claude-opus-5-5",
          thinkingLevel: "high",
        },
      }),
    );

    // 4. Switch back to API provider -> sends mainBrain: null without leaving stale mainBrain
    hooks.cells = [];
    hooks.cursor = 0;
    const tree4 = ConversationModelSettings({
      settings: afterAg,
      onSettingsUpdated,
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });
    const fields4 = findElements<ComponentProps<typeof ModelSelectionFields>>(tree4, ModelSelectionFields)[0]!;
    fields4.props.onProviderChange("api-anthropic");
    await Promise.resolve();
    await Promise.resolve();

    expect(saveSpy).toHaveBeenNthCalledWith(
      4,
      "model",
      3,
      expect.objectContaining({
        mainBrain: null,
        defaultProvider: "api-anthropic",
        defaultModel: "claude-sonnet-4",
        thinkingLevel: "high",
      }),
    );
    const fourthPayload = saveSpy.mock.calls[3]?.[2] as Record<string, unknown>;
    expect(fourthPayload.mainBrain).toBeNull();
  });

  it("wraps the trigger in a 350ms Tooltip showing active model and thinking level while keeping the Model selection aria-label prefix", () => {
    const agTree = ConversationModelSettings({
      settings: makeSettings({
        externalClients: antigravityClients(),
        model: {
          mainBrain: {
            provider: "acp:antigravity",
            modelId: "gemini-4-neon",
            thinkingLevel: "xhigh",
          },
        },
      }),
      onSettingsUpdated: vi.fn(),
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });

    const agTooltips = findElements<ComponentProps<typeof Tooltip>>(agTree, Tooltip);
    expect(agTooltips).toHaveLength(1);
    expect(agTooltips[0]!.props.delay).toBe(350);
    const agTooltipContents = findElements<ComponentProps<typeof Tooltip.Content>>(agTree, Tooltip.Content);
    expect(agTooltipContents).toHaveLength(1);
    expect(agTooltipContents[0]!.props.children).toBe("Gemini 4 Neon · 超高");

    const agTrigger = findElements<ComponentProps<typeof Button>>(agTooltips[0]!, Button)[0]!;
    expect(agTrigger.props["aria-label"]).toBe("模型选择 · Gemini 4 Neon · 超高");
    expect(agTrigger.props["aria-label"]?.startsWith("模型选择")).toBe(true);

    hooks.cells = [];
    hooks.cursor = 0;
    const emptyTree = ConversationModelSettings({
      settings: null,
      onSettingsUpdated: vi.fn(),
      showProcess: false,
      onShowProcessChange: vi.fn(),
    });
    const emptyTooltip = findElements<ComponentProps<typeof Tooltip>>(emptyTree, Tooltip)[0]!;
    const emptyContent = findElements<ComponentProps<typeof Tooltip.Content>>(emptyTree, Tooltip.Content)[0]!;
    expect(emptyContent.props.children).toBe("模型选择");
    const emptyTrigger = findElements<ComponentProps<typeof Button>>(emptyTooltip, Button)[0]!;
    expect(emptyTrigger.props["aria-label"]).toBe("模型选择");
  });
});
