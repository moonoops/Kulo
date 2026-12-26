import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness, LiveDoc, MemoryStorage, UserEntry, createRegistry } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMPACTION_CONFIG as defaults, buildAdaptiveCompactionPolicy, computeAgentContextThresholds,
  computeContextThresholds, effectiveContextWindow, resolveHubConfig,
} from "../packages/hub/src/config.js";
import { modelsForCompaction, resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { MODEL_CONFIG_FIELDS, MODEL_PATCH_FIELDS, toProviderModelItem } from "../packages/hub/src/provider-connections.js";
import { parseModelListPage } from "../packages/hub/src/provider-discovery.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { sanitizeCustomModelList } from "../packages/hub/src/settings.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const model = { provider: "budget", id: "m", contextWindow: 1_000_000, maxTokens: 64_000 };

describe("Model-aware context budgets", () => {
  it.each([
    [512_000, 358_400, 409_600, 443_904, 102_400],
    [524_288, 367_002, 419_430, 456_192, 104_858],
    [1_000_000, 700_000, 800_000, 900_000, 192_000],
    [1_048_576, 734_003, 838_861, 943_718, 192_000],
  ])("uses the declared %i window with 64k of output capacity", (window, softLimit, warnLimit, blocking, keepRecentTokens) => {
    const route = { ...model, contextWindow: window };
    const t = computeContextThresholds(defaults, route);
    expect(t).toMatchObject({ window, softLimit, warnLimit, blocking, keepRecentTokens });
    expect(computeAgentContextThresholds(defaults, route)).toEqual(t);
    const policy = buildAdaptiveCompactionPolicy(defaults, [route]).modelOverrides!["budget/m"]!;
    expect(window - policy.reserveTokens).toBe(blocking);
    expect(blocking - policy.backgroundTokens).toBe(softLimit);
    expect(policy.keepRecentTokens).toBe(keepRecentTokens);
  });

  it("fits the input and user ceilings once, with bounded output and tool headroom", () => {
    const route = { ...model, maxInputTokens: 524_288, contextWindowCap: 512_000 };
    const effective = { ...model, contextWindow: 512_000 };
    expect(effectiveContextWindow(route)).toBe(512_000);
    expect(effectiveContextWindow({ ...route, maxInputTokens: 128_000 })).toBe(128_000);
    expect(effectiveContextWindow({ maxInputTokens: 524_288 })).toBe(524_288);
    expect(effectiveContextWindow({ contextWindow: Infinity, maxInputTokens: -1 })).toBe(256_000);
    expect(computeAgentContextThresholds(defaults, route)).toEqual(computeContextThresholds(defaults, effective));
    const policy = buildAdaptiveCompactionPolicy(defaults, [route]).modelOverrides!["budget/m"]!;
    expect(model.contextWindow - policy.reserveTokens).toBe(443_904);
    expect(computeContextThresholds(defaults, { ...effective, maxTokens: 128_000 }))
      .toMatchObject({ softLimit: 318_464, warnLimit: 351_232, blocking: 384_000 });
    for (const contextWindow of [256_001, 320_000, 512_000, 1_000_000]) {
      for (const maxTokens of [0, 8192, 64_000, 128_000, 1_000_000]) {
        const t = computeContextThresholds(defaults, { contextWindow, maxTokens });
        expect(t.reserveTokens).toBeLessThanOrEqual(contextWindow / 4);
        expect(t.reserveTokens).toBeGreaterThanOrEqual(contextWindow / 10);
        expect(t.keepRecentTokens).toBeLessThan(t.softLimit);
        expect(t.softLimit).toBeLessThan(t.warnLimit);
        expect(t.warnLimit).toBeLessThan(t.blocking);
      }
    }
  });

  it("matches Durable's field precedence and distinguishes background opt-out from disabling all compaction", () => {
    const custom = { ...defaults, keepRecentTokens: 50_000, backgroundTokens: 0 };
    expect(computeAgentContextThresholds(custom, model)).toMatchObject({
      enabled: true, softLimit: 900_000, blocking: 900_000, keepRecentTokens: 50_000, backgroundTokens: 0,
    });
    const agent = { enabled: false, keepRecentTokens: 122, modelOverrides: { "budget/m": { backgroundTokens: 80_000 } } };
    expect(computeAgentContextThresholds(defaults, model, agent)).toMatchObject({
      enabled: false, keepRecentTokens: 192_000, backgroundTokens: 80_000, softLimit: 820_000,
    });
    const specific = { "budget/m": { enabled: true, reserveTokens: 123_456, keepRecentTokens: 22_000 } };
    expect(computeAgentContextThresholds(defaults, model, { ...agent, modelOverrides: specific })).toMatchObject({
      enabled: true, blocking: 876_544, keepRecentTokens: 22_000, backgroundTokens: 200_000,
    });
  });

  it.each([
    [512_000, 358_400, false, false], [524_288, 367_002, true, false],
    [1_000_000, 700_000, true, false], [1_048_576, 734_003, false, false],
    [512_000, 443_904, true, true],
  ] as const)("uses %i windows and triggers only past %i tokens for thinking aliases", async (contextWindow, threshold, thinkingEnabled, blockingOnly) => {
    const provider = "api-budget", id = "budget-chat";
    const scripted = createScriptedModels({ provider, models: [{ id, contextWindow, maxTokens: 64_000, reasoning: true }] });
    const config = resolveHubConfig({ model: {
      defaultProvider: provider, defaultModel: id, gatewayDisabled: true,
      customProviders: [{ id: provider, name: "Budget", api: "openai-completions", baseUrl: "https://example.invalid/v1",
        models: [{ id, thinkingEnabled, thinkingLevels: [{ id: "careful", label: "Careful", value: "high" }] }] }],
    } }).model;
    const models = withThinkingLevelModels(scripted.models);
    const selection = resolveModelThinkingSelection(models, provider, id, "careful", config);
    expect(selection.model.modelId).toMatch(/^kulo-thinking:/);
    const policy = blockingOnly ? { ...defaults, backgroundTokens: 0 } : defaults;
    const compaction = buildAdaptiveCompactionPolicy(policy, modelsForCompaction(models, config));
    expect(compaction.modelOverrides![provider + "/" + selection.model.modelId]).toEqual(compaction.modelOverrides![provider + "/" + id]);
    expect(models.getModels().map(m => m.id)).toEqual([id]);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry(), settings: { compaction }, identity: { attribution: null } }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, { agent: selection });
    // Pi estimates plain text at 3.5 chars/token. Keep enough distinct entries
    // for a real summary cut and cross the configured line in the second turn.
    const fill = (tokens: number) => conv.commit(async tx => {
      for (let left = tokens; left > 0; left -= 20_000) {
        const content = "x".repeat(Math.floor(Math.min(20_000, left) * 3.5));
        await tx.appendEntry(UserEntry, conv.id, { model: [{ role: "user", content, timestamp: left }] });
      }
    }, ctx);
    const submit = async () => {
      await (await conv.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
      await conv.waitForIdle(ctx);
      await waitFor(async () => !(await harness.snapshot(LiveDoc, conv.id, ctx))?.compactions?.length);
      await conv.waitForIdle(ctx);
      return (await conv.context(ctx)).head;
    };
    await fill(threshold - 1); // one more token from "go" exactly reaches the threshold
    expect(await submit()).toBeUndefined();
    expect(scripted.calls).toHaveLength(1);
    // After the first response Durable uses measured usage (including cached
    // tokens). The faux provider counts four characters per token, unlike Pi.
    const response = (await conv.context(ctx)).messages.findLast(message => message.role === "assistant");
    const measured = response!.usage.totalTokens;
    expect(measured).toBeGreaterThan(160_000);
    await fill(threshold - measured); // "go" now exceeds the threshold by exactly one token
    expect((await submit())?.kind).toBe("pi.compaction");
    expect(scripted.calls).toHaveLength(3);
  });
});

describe("Provider input ceiling persistence", () => {
  it("keeps declared input and output separate, validates untrusted values and excludes non-chat models", () => {
    const { models } = parseModelListPage({ data: [
      { id: "a", context_length: 1_000_000, max_input_tokens: 524_288, top_provider: { context_length: 512_000 }, max_tokens: 5, max_output_tokens: 64_000 },
      { id: "b", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 },
      { id: "c", context_window: -1, input_token_limit: 0.5, max_input_tokens: "1000000", max_tokens: Infinity },
      { id: "d", max_input_tokens: 10_000_001, context_length: Number.MAX_SAFE_INTEGER },
    ] }, "openai-completions");
    expect(models).toEqual([
      { id: "a", contextWindow: 1_000_000, maxInputTokens: 512_000, maxTokens: 64_000 },
      { id: "b", contextWindow: 1_048_576, maxInputTokens: 1_048_576, maxTokens: 65_536 },
      { id: "c" }, { id: "d" },
    ]);
    expect(sanitizeCustomModelList([models[0]])).toEqual([models[0]]);
    expect(MODEL_CONFIG_FIELDS.has("maxInputTokens")).toBe(true);
    expect(MODEL_PATCH_FIELDS.has("maxInputTokens")).toBe(false);
    for (const maxInputTokens of [-1, 0, 1.5, 10_000_001, "512000"]) {
      expect(() => sanitizeCustomModelList([{ id: "m", maxInputTokens }])).toThrow("输入上限");
    }
    expect(() => sanitizeCustomModelList([{ id: "m", purpose: "image", maxInputTokens: 512_000 }])).toThrow("输入上限");
  });

  it("prefers route limits over registry guesses, using registry input only when the route omits the window", async () => {
    const manager = new KuloProviderManager({ stateDir: useTempDir("kulo-registry-budget-") });
    vi.spyOn(manager.metadataRegistry, "lookup").mockReturnValue({ source: "models.dev", contextWindow: 1_000_000, maxInputTokens: 512_000 });
    const srv = await createMockHttpServer(() => ({ data: [
      { id: "declared", context_window: 1_048_576, max_input_tokens: 524_288 },
      { id: "window-only", context_window: 1_000_000 }, { id: "no-window" },
    ] }));
    const res = await manager.discoverModels({ api: "openai-completions", baseUrl: srv.origin + "/v1", apiKey: "local-mock-key" });
    expect(res.ok).toBe(true);
    expect(res.models.map(m => [m.id, m.contextWindow, m.maxInputTokens])).toEqual([
      ["declared", 1_048_576, 524_288], ["window-only", 1_000_000, 1_000_000], ["no-window", 1_000_000, 512_000],
    ]);
    const provider = "kulo-gateway";
    const window = (id: string) => manager.models.getModel(provider, id)?.contextWindow;
    manager.syncProviders(resolveHubConfig({ model: {
      baseUrl: srv.origin + "/v1", apiMode: "openai-completions", defaultProvider: provider, defaultModel: "no-window",
      gatewayModels: res.models.map(m => ({ id: m.id, contextWindow: 1_000_000 })),
    } }).model, {});
    expect(window("window-only")).toBe(512_000);
    await manager.setApiKey(provider, "local-mock-key");
    expect([window("window-only"), window("no-window"), window("declared")]).toEqual([1_000_000, 512_000, 524_288]);
  });

  it("applies a subscription cap to its exact template without borrowing another model's long window", () => {
    const manager = new KuloProviderManager({ stateDir: useTempDir("kulo-sub-budget-") });
    const provider = "anthropic";
    const known = manager.models.getModels(provider).find(m => m.contextWindow >= 100_000)!;
    const sync = (contextWindow: number, maxInputTokens?: number) => manager.syncProviders(resolveHubConfig({ model: {
      defaultProvider: provider, defaultModel: known.id, gatewayDisabled: true,
      subscriptionModels: { [provider]: [{ id: known.id, contextWindow, maxInputTokens }, { id: "claude-unknown-future" }] },
    } }).model, {});
    sync(known.contextWindow + 10_000);
    expect(manager.models.getModel(provider, known.id)?.contextWindow).toBe(known.contextWindow);
    expect(manager.models.getModel(provider, "claude-unknown-future")?.contextWindow).toBeLessThanOrEqual(256_000);
    sync(96_000);
    expect(manager.models.getModel(provider, known.id)?.contextWindow).toBe(96_000);
    sync(96_000, 64_000);
    expect(manager.models.getModel(provider, known.id)).toMatchObject({ contextWindow: 64_000, maxInputTokens: 64_000 });
  });

  it.each(["kulo-gateway", "api-custom"])("keeps %s caps through refresh, incomplete catalogs, restart and endpoint changes", async pid => {
    const stateDir = useTempDir("kulo-budget-");
    let maxInput: number | undefined = 1_000_000;
    const srv = await createMockHttpServer(() => ({ data: [
      { id: "budget-chat", context_length: 1_000_000, max_input_tokens: maxInput, max_output_tokens: 64_000 },
    ] }));
    const config = (contextWindow: number, url = srv.origin + "/v1", maxInputTokens?: number) => {
      const models = [{ id: "budget-chat", contextWindow, maxInputTokens, maxTokens: 128_000 }];
      return resolveHubConfig({ stateDir, model: {
        baseUrl: url, apiMode: "openai-completions", defaultProvider: pid, defaultModel: "budget-chat",
        gatewayDisabled: pid !== "kulo-gateway", gatewayModels: pid === "kulo-gateway" ? models : [],
        customProviders: pid === "kulo-gateway" ? [] : [{ id: pid, name: "Budget", api: "openai-completions", baseUrl: url, models }],
      } }).model;
    };
    let manager = new KuloProviderManager({ stateDir });
    const active = () => manager.models.getModel(pid, "budget-chat")!;
    manager.syncProviders(config(512_000), {});
    await manager.setApiKey(pid, "local-mock-key");
    expect(active()).toMatchObject({ contextWindow: 512_000, maxInputTokens: 1_000_000, maxTokens: 64_000 });
    expect(toProviderModelItem(active())).toMatchObject({ contextWindow: 512_000, maxInputTokens: 1_000_000 });
    maxInput = 400_000;
    await manager.refreshProvider(pid);
    expect(active()).toMatchObject({ contextWindow: 400_000, maxInputTokens: 400_000 });
    maxInput = undefined;
    await manager.refreshProvider(pid);
    expect(active().contextWindow).toBe(400_000);
    manager = new KuloProviderManager({ stateDir });
    manager.syncProviders(config(524_288), {});
    expect(active().contextWindow).toBe(400_000);
    manager.syncProviders(config(256_000), {});
    await manager.models.refresh({ providers: [pid], allowNetwork: false });
    expect(active().contextWindow).toBe(256_000);
    manager.syncProviders(config(524_288, undefined, 300_000), {});
    await manager.models.refresh({ providers: [pid], allowNetwork: false });
    expect(active().contextWindow).toBe(300_000);
    manager.syncProviders(config(524_288, srv.origin + "/other/v1"), {});
    await manager.models.refresh({ providers: [pid], allowNetwork: false });
    expect(active().contextWindow).toBe(524_288);
    expect(srv.requests).toHaveLength(3);
  });
});
