import { describe, expect, it } from "vitest";
import type { ExternalClientConnection, KuloSettingsView } from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config";
import {
  KuloSettingsDoc,
  SettingsUpdateError,
  applySettingsBlockUpdate,
  hydrateSettingsFromConfig,
  parseMainBrainConfig,
  rollbackSettingsToSnapshot,
  toPublicSettingsView,
  validateMainBrainConfig,
} from "../packages/hub/src/settings";
import {
  MAIN_BRAIN_ANTIGRAVITY_LABEL,
  MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
  buildAntigravityMainBrainGroup,
  buildMainModelChangePatch,
  buildMainProviderChangePatch,
  buildMainThinkingChangePatch,
  pickDefaultMainBrainModel,
  resolveActiveMainModelSelection,
  withMainBrainProviderGroup,
} from "../packages/web/src/features/settings/main-brain-provider-options";
import { buildProviderModelGroups, selectedDefaultProvider } from "../packages/web/src/features/settings/settings-helpers";

function antigravityClient(
  envId: string,
  models: ExternalClientConnection["models"],
): ExternalClientConnection {
  return {
    id: `antigravity:${envId}`,
    kind: "antigravity",
    envId,
    verifiedAt: 1,
    models,
    updatedAt: 1,
  };
}

function codexClient(envId = "local"): ExternalClientConnection {
  return {
    id: `codex:${envId}`,
    kind: "codex",
    envId,
    verifiedAt: 1,
    models: [{ id: "gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high", "xhigh"] }],
    updatedAt: 1,
  };
}

function baseSettingsDoc() {
  const doc = KuloSettingsDoc.definition.initial();
  doc.initialized = true;
  doc.roles = {
    coder: {
      id: "coder",
      label: "Coder",
      whenToUse: "Implementation",
      prompt: "Work carefully.",
      enabled: true,
      readOnly: false,
      allowSubagents: false,
      thinkingLevel: "auto",
    },
  };
  doc.model = {
    baseUrl: "https://api.openai.com/v1",
    apiMode: "openai-responses",
    defaultProvider: "api-openai",
    defaultModel: "gpt-5",
    thinkingLevel: "high",
    contextWindow: 256_000,
    compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768 },
    customProviders: [
      {
        id: "api-openai",
        name: "OpenAI API",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: [
          { id: "gpt-4o-mini", name: "GPT-4o mini" },
          { id: "gpt-5", name: "GPT-5" },
        ],
      },
      {
        id: "api-anthropic",
        name: "Claude API",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
      },
    ],
    gatewayDisabled: true,
  };
  return doc;
}

describe("mainBrain settings backend (settings-roles & settings)", () => {
  it("parses valid mainBrain configs and rejects malformed inputs", () => {
    expect(parseMainBrainConfig(undefined)).toBeUndefined();
    expect(parseMainBrainConfig(null)).toBeUndefined();
    expect(
      parseMainBrainConfig({
        provider: " acp:antigravity ",
        modelId: " gemini-4-neon ",
        thinkingLevel: " xhigh ",
      }),
    ).toEqual({
      provider: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "xhigh",
    });
    expect(
      parseMainBrainConfig({ provider: "acp:antigravity", modelId: "gemini-4-neon" }),
    ).toEqual({
      provider: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "medium",
    });

    for (const invalid of [
      "acp:antigravity",
      [],
      { provider: "openai", modelId: "gpt-5", thinkingLevel: "medium" },
      { provider: "acp:codex", modelId: "gpt-5", thinkingLevel: "medium" },
      { provider: "acp:antigravity", modelId: "", thinkingLevel: "medium" },
      { provider: "acp:antigravity", modelId: "   ", thinkingLevel: "medium" },
      { provider: "acp:antigravity", modelId: "bad\nmodel", thinkingLevel: "medium" },
      { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "" },
      { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "auto" },
      { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "bad level!" },
      { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: null },
      { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "high", extra: true },
    ]) {
      expect(() => parseMainBrainConfig(invalid)).toThrow(SettingsUpdateError);
    }
  });

  it("validates Antigravity connection, advertised models, unprobed clients, and probed efforts", () => {
    const valid = { provider: "acp:antigravity" as const, modelId: "gemini-4-neon", thinkingLevel: "xhigh" };

    expect(() => validateMainBrainConfig(valid, undefined)).toThrow(
      "请先在「智能体 → 第三方 Agent」连接 Antigravity 客户端。",
    );
    expect(() => validateMainBrainConfig(valid, { "codex:local": codexClient() })).toThrow(
      "请先在「智能体 → 第三方 Agent」连接 Antigravity 客户端。",
    );

    // Connected but unprobed (empty models) is tolerated.
    const unprobed = { "antigravity:local": antigravityClient("local", []) };
    expect(() => validateMainBrainConfig(valid, unprobed)).not.toThrow();

    // Multi-device clients validate union of models & probed efforts.
    const multiClients = {
      "antigravity:macmini": antigravityClient("macmini", [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true },
        { id: "fast-no-think", name: "Fast", effortCapability: "unsupported" },
      ]),
      "antigravity:linux": antigravityClient("linux", [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"] },
        { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
      ]),
    };

    expect(() => validateMainBrainConfig(valid, multiClients)).not.toThrow();
    expect(() =>
      validateMainBrainConfig({ provider: "acp:antigravity", modelId: "gemini-4-carbon", thinkingLevel: "high" }, multiClients),
    ).not.toThrow();
    expect(() =>
      validateMainBrainConfig({ provider: "acp:antigravity", modelId: "fast-no-think", thinkingLevel: "off" }, multiClients),
    ).not.toThrow();
    expect(() =>
      validateMainBrainConfig({ provider: "acp:antigravity", modelId: "missing-model", thinkingLevel: "medium" }, multiClients),
    ).toThrow("Antigravity 客户端中不存在模型");
    expect(() =>
      validateMainBrainConfig({ provider: "acp:antigravity", modelId: "gemini-4-carbon", thinkingLevel: "xhigh" }, multiClients),
    ).toThrow("不支持思考强度");
    expect(() =>
      validateMainBrainConfig({ provider: "acp:antigravity", modelId: "fast-no-think", thinkingLevel: "high" }, multiClients),
    ).toThrow("不支持思考强度");
  });

  it("saves, loads, rolls back, and clears mainBrain while keeping defaultProvider/defaultModel untouched (B1)", () => {
    const doc = baseSettingsDoc();
    doc.externalClients = {
      "antigravity:macmini": antigravityClient("macmini", [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true },
        { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
      ]),
    };

    // Guard B1: never allow setting defaultProvider directly to acp:antigravity.
    expect(() =>
      applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
        defaultProvider: "acp:antigravity",
        defaultModel: "gemini-4-neon",
      }),
    ).toThrow(SettingsUpdateError);

    // Enable mainBrain without touching defaultProvider / defaultModel / API thinkingLevel.
    const revBeforeEnable = doc.globalRevision;
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "xhigh" },
    });
    expect(doc.model.mainBrain).toEqual({
      provider: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "xhigh",
    });
    expect(doc.model.defaultProvider).toBe("api-openai");
    expect(doc.model.defaultModel).toBe("gpt-5");
    expect(doc.model.thinkingLevel).toBe("high");

    // Public settings view and hydrate preserve mainBrain cleanly.
    const view = toPublicSettingsView(doc, "/tmp/kulo-id");
    expect(view.blocks.model.value.mainBrain).toEqual(doc.model.mainBrain);
    expect(view.blocks.model.value.defaultProvider).toBe("api-openai");
    expect(view.blocks.model.value.defaultModel).toBe("gpt-5");

    const rehydrated = structuredClone(doc);
    hydrateSettingsFromConfig(rehydrated, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    expect(rehydrated.model.mainBrain).toEqual(doc.model.mainBrain);
    expect(rehydrated.model.defaultProvider).toBe("api-openai");
    expect(rehydrated.model.defaultModel).toBe("gpt-5");

    // Rollback restores pre-mainBrain state cleanly.
    const snapshotRev = doc.globalRevision;
    expect(snapshotRev).toBe(revBeforeEnable + 1);
    const rolled = structuredClone(doc);
    rollbackSettingsToSnapshot(rolled, snapshotRev, rolled.globalRevision);
    expect(rolled.model.mainBrain).toBeUndefined();
    expect(rolled.model.defaultProvider).toBe("api-openai");
    expect(rolled.model.defaultModel).toBe("gpt-5");

    // Clearing via mainBrain: null leaves API defaultProvider / defaultModel intact.
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, { mainBrain: null });
    expect(doc.model.mainBrain).toBeUndefined();
    expect(doc.model.defaultProvider).toBe("api-openai");
    expect(doc.model.defaultModel).toBe("gpt-5");

    // Re-enable, then clear by switching back to an API provider with mainBrain omitted.
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-carbon", thinkingLevel: "high" },
    });
    expect(doc.model.mainBrain?.modelId).toBe("gemini-4-carbon");
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      defaultProvider: "api-anthropic",
      defaultModel: "claude-sonnet-4",
      thinkingLevel: "medium",
    });
    expect(doc.model.mainBrain).toBeUndefined();
    expect(doc.model.defaultProvider).toBe("api-anthropic");
    expect(doc.model.defaultModel).toBe("claude-sonnet-4");
  });

  it("loads cleanly and tolerates unrelated edits after Antigravity clients are removed", () => {
    const doc = baseSettingsDoc();
    doc.externalClients = {
      "antigravity:macmini": antigravityClient("macmini", [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
      ]),
    };
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
    });

    // Simulate all Antigravity clients being removed.
    delete doc.externalClients;

    // Settings load & hydrate must NOT crash.
    const view = toPublicSettingsView(doc, "/tmp/kulo-id");
    expect(view.blocks.model.value.mainBrain).toEqual({
      provider: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "medium",
    });
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    expect(doc.model.mainBrain?.modelId).toBe("gemini-4-neon");

    // Unrelated model update carrying unchanged mainBrain still succeeds.
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      ...view.blocks.model.value,
      contextWindow: 128_000,
    });
    expect(doc.model.contextWindow).toBe(128_000);
    expect(doc.model.mainBrain?.modelId).toBe("gemini-4-neon");

    // Explicitly changing mainBrain while disconnected fails with the clear Chinese message.
    expect(() =>
      applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "high" },
      }),
    ).toThrow("请先在「智能体 → 第三方 Agent」连接 Antigravity 客户端。");

    // Switching back to API clears mainBrain cleanly.
    applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      mainBrain: null,
      defaultProvider: "api-openai",
      defaultModel: "gpt-5",
    });
    expect(doc.model.mainBrain).toBeUndefined();
  });
});

describe("mainBrain Web provider options & patch builders", () => {
  const apiModelValue: KuloSettingsView["blocks"]["model"]["value"] = {
    baseUrl: "https://api.openai.com/v1",
    apiMode: "openai-responses",
    defaultProvider: "api-openai",
    defaultModel: "gpt-5",
    thinkingLevel: "high",
    contextWindow: 256_000,
    customProviders: [
      {
        id: "api-openai",
        name: "OpenAI API",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: [
          { id: "gpt-4o-mini", name: "GPT-4o mini" },
          { id: "gpt-5", name: "GPT-5" },
        ],
      },
      {
        id: "api-anthropic",
        name: "Claude API",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
      },
    ],
    gatewayDisabled: true,
  };

  const multiAntigravityClients: Record<string, ExternalClientConnection> = {
    "codex:local": codexClient(),
    "antigravity:linux": antigravityClient("linux", [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"] },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high", "xhigh"] },
    ]),
    "antigravity:macmini": antigravityClient("macmini", [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
      { id: "fast-no-think", name: "Fast", effortCapability: "unsupported" },
    ]),
  };

  it("hides Antigravity when unconnected and exposes ONE aggregated group across devices", () => {
    const apiGroups = buildProviderModelGroups(apiModelValue, []);
    expect(buildAntigravityMainBrainGroup(undefined)).toBeUndefined();
    expect(buildAntigravityMainBrainGroup({ "codex:local": codexClient() })).toBeUndefined();
    expect(withMainBrainProviderGroup(apiGroups, { "codex:local": codexClient() })).toEqual(apiGroups);

    // Still exposes the Antigravity group when mainBrain is already active even if clients were removed.
    const detached = buildAntigravityMainBrainGroup(undefined, {
      provider: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "medium",
    });
    expect(detached).toEqual({
      providerId: MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
      label: MAIN_BRAIN_ANTIGRAVITY_LABEL,
      models: [],
    });

    // Aggregates MacMini + Linux into ONE Antigravity group with deduplicated models & probed efforts (including xhigh).
    const group = buildAntigravityMainBrainGroup(multiAntigravityClients)!;
    expect(group.providerId).toBe("acp:antigravity");
    expect(group.label).toBe("Antigravity");
    expect(group.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
      "fast-no-think",
    ]);
    const neon = group.models.find((m) => m.id === "gemini-4-neon")!;
    expect(neon.supportedThinkingLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(neon.thinkingLevels?.map((level) => level.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(neon.thinkingLevels?.map((level) => level.value)).toEqual(["low", "medium", "high", "xhigh"]);

    const opus = group.models.find((m) => m.id === "claude-opus-5-5")!;
    expect(opus.supportedThinkingLevels).toEqual(["low", "medium", "high"]);

    const fast = group.models.find((m) => m.id === "fast-no-think")!;
    expect(fast.reasoning).toBe(false);
    expect(fast.supportedThinkingLevels).toEqual(["off"]);

    // Default picker selects isDefault / neon first.
    expect(pickDefaultMainBrainModel(group.models, multiAntigravityClients)?.id).toBe("gemini-4-neon");
    const nonDefaultClients = {
      "antigravity:macmini": antigravityClient("macmini", [
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
      ]),
    };
    const nonDefaultGroup = buildAntigravityMainBrainGroup(nonDefaultClients)!;
    expect(pickDefaultMainBrainModel(nonDefaultGroup.models, nonDefaultClients)?.id).toBe("gemini-4-neon");
  });

  it("builds clean patches in both directions (API -> Antigravity -> API) without polluting defaultProvider/defaultModel", () => {
    const doc = baseSettingsDoc();
    doc.externalClients = multiAntigravityClients;

    const persistLikeModelsModule = (patch: Record<string, unknown>) => {
      const current = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model;
      const payload = {
        baseUrl: current.value.baseUrl,
        apiMode: current.value.apiMode,
        defaultProvider: selectedDefaultProvider(current.value),
        defaultModel: current.value.defaultModel,
        thinkingLevel: current.value.thinkingLevel,
        ...(current.value.mainBrain ? { mainBrain: current.value.mainBrain } : {}),
        contextWindow: current.value.contextWindow ?? 256_000,
        compaction: current.value.compaction,
        customProviders: current.value.customProviders ?? [],
        ...(current.value.gatewayDisabled ? { gatewayDisabled: true } : {}),
        ...patch,
      };
      applySettingsBlockUpdate(doc, "model", current.revision, payload);
      return toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;
    };

    let current = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;
    let groups = withMainBrainProviderGroup(buildProviderModelGroups(current, []), doc.externalClients, current.mainBrain);

    expect(resolveActiveMainModelSelection(current)).toEqual({
      providerId: "api-openai",
      modelId: "gpt-5",
      thinkingLevel: "high",
      isMainBrain: false,
    });

    // 1. Switch API -> Antigravity
    const toAgPatch = buildMainProviderChangePatch(current, "acp:antigravity", groups, doc.externalClients);
    expect(toAgPatch).toEqual({
      mainBrain: {
        provider: "acp:antigravity",
        modelId: "gemini-4-neon",
        thinkingLevel: "high",
      },
    });
    expect(toAgPatch).not.toHaveProperty("defaultProvider");
    expect(toAgPatch).not.toHaveProperty("defaultModel");

    current = persistLikeModelsModule(toAgPatch!);
    expect(current.defaultProvider).toBe("api-openai");
    expect(current.defaultModel).toBe("gpt-5");
    expect(current.thinkingLevel).toBe("high");
    expect(resolveActiveMainModelSelection(current)).toEqual({
      providerId: "acp:antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "high",
      isMainBrain: true,
    });

    // 2. Change thinkingLevel while Antigravity is active -> xhigh
    const effortPatch = buildMainThinkingChangePatch(current, "xhigh");
    expect(effortPatch).toEqual({
      mainBrain: {
        provider: "acp:antigravity",
        modelId: "gemini-4-neon",
        thinkingLevel: "xhigh",
      },
    });
    current = persistLikeModelsModule(effortPatch);
    expect(current.defaultProvider).toBe("api-openai");
    expect(current.defaultModel).toBe("gpt-5");
    expect(current.thinkingLevel).toBe("high");
    expect(current.mainBrain?.thinkingLevel).toBe("xhigh");

    // 3. Change model while Antigravity is active -> claude-opus-5-5 (clamps xhigh -> medium!)
    groups = withMainBrainProviderGroup(buildProviderModelGroups(current, []), doc.externalClients, current.mainBrain);
    const modelPatch = buildMainModelChangePatch(current, "claude-opus-5-5", groups);
    expect(modelPatch).toEqual({
      mainBrain: {
        provider: "acp:antigravity",
        modelId: "claude-opus-5-5",
        thinkingLevel: "medium",
      },
    });
    current = persistLikeModelsModule(modelPatch!);
    expect(current.defaultProvider).toBe("api-openai");
    expect(current.defaultModel).toBe("gpt-5");
    expect(current.mainBrain).toEqual({
      provider: "acp:antigravity",
      modelId: "claude-opus-5-5",
      thinkingLevel: "medium",
    });

    // 4. Switch back Antigravity -> same API provider (restores gpt-5 and clears mainBrain)
    const backToOpenAiPatch = buildMainProviderChangePatch(current, "api-openai", groups, doc.externalClients);
    expect(backToOpenAiPatch).toEqual({
      mainBrain: null,
      defaultProvider: "api-openai",
      defaultModel: "gpt-5",
      thinkingLevel: "high",
    });
    current = persistLikeModelsModule(backToOpenAiPatch!);
    expect(current.mainBrain).toBeUndefined();
    expect(current.defaultProvider).toBe("api-openai");
    expect(current.defaultModel).toBe("gpt-5");
    expect(resolveActiveMainModelSelection(current).isMainBrain).toBe(false);

    // 5. Switch API -> Antigravity -> different API provider (api-anthropic) -> Unselected
    current = persistLikeModelsModule(buildMainProviderChangePatch(current, "acp:antigravity", groups, doc.externalClients)!);
    expect(current.mainBrain?.provider).toBe("acp:antigravity");

    const toAnthropicPatch = buildMainProviderChangePatch(current, "api-anthropic", groups, doc.externalClients);
    expect(toAnthropicPatch).toEqual({
      mainBrain: null,
      defaultProvider: "api-anthropic",
      defaultModel: "claude-sonnet-4",
      thinkingLevel: "high",
    });
    current = persistLikeModelsModule(toAnthropicPatch!);
    expect(current.mainBrain).toBeUndefined();
    expect(current.defaultProvider).toBe("api-anthropic");
    expect(current.defaultModel).toBe("claude-sonnet-4");

    current = persistLikeModelsModule(buildMainProviderChangePatch(current, "acp:antigravity", groups, doc.externalClients)!);
    const toUnselectedPatch = buildMainProviderChangePatch(current, "", groups, doc.externalClients);
    expect(toUnselectedPatch).toEqual({
      mainBrain: null,
      defaultProvider: "",
      defaultModel: "",
    });
    current = persistLikeModelsModule(toUnselectedPatch!);
    expect(current.mainBrain).toBeUndefined();
    expect(current.defaultProvider).toBe("");
    expect(current.defaultModel).toBe("");

    // 6. Switching to Antigravity when client has zero discovered models returns null safely.
    const emptyAgClients = { "antigravity:local": antigravityClient("local", []) };
    const emptyGroups = withMainBrainProviderGroup(buildProviderModelGroups(apiModelValue, []), emptyAgClients);
    expect(buildMainProviderChangePatch(apiModelValue, "acp:antigravity", emptyGroups, emptyAgClients)).toBeNull();
  });
});
