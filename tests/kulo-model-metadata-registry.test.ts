import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type {
  CustomProviderConfig, KuloSettingsView, ModelConfigurationDraft, ModelConfigurationSaveResult,
  ModelConfigurationWorkspace, ModelModality, ProviderCatalogItem, ProviderModelItem, ResolveModelMetadataResponse,
} from "@kulo/protocol";
import { startKuloHubServer } from "@kulo/hub";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { KuloModelConfiguration, ModelConfigurationDoc,
  type ModelConfigurationOptions } from "../packages/hub/src/model-configuration.js";
import { buildNormalizedCatalog, normalizeModelIdCandidates } from "../packages/hub/src/model-metadata-parser.js";
import { KuloModelMetadataRegistry } from "../packages/hub/src/model-metadata-registry.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient, createHubFixture, createScriptedModels, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { autoCleanup, stubEnv, useTempDir, writeFile } from "./helpers/temp-env.js";

const OAI = "openai-completions" as const;
const RESP = "openai-responses" as const;
const ANT = "anthropic-messages" as const;
const GEM = "google-generative-ai" as const;
const VTX = "google-vertex" as const;
const SECRET = "syn-s42";
const P_URL = "https://p.test/v1";
const EX = "api-existing";
const G4C = "gemini-4-carbon";
const G4N = "gemini-4-neon";
const G54 = "gpt-5.4";
const ALL_IN: ModelModality[] = ["text", "image", "audio", "video", "pdf"];
const PDF3: ModelModality[] = ["text", "image", "pdf"];
const LV3 = ["low", "medium", "high"];
const LV4 = ["low", "medium", "high", "xhigh"];
const LVL = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
const ENV0 = Object.fromEntries(["KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY"].map((k) => [k, ""]));
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const rejC = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

async function openRealHttp(stateDir: string, model?: Partial<KuloModelConfig>) {
  const hub = await openTestHub({ config: {
      authToken: HUB_TEST_ADMIN_TOKEN, stateDir, identityDir: path.join(stateDir, "id"),
      localEnvRoot: path.join(stateDir, "rt"), enableLocalEnv: false, watchdogMinutes: 0,
      memory: { ...resolveHubConfig().memory, enabled: false },
      model: { baseUrl: "http://127.0.0.1:9/v1", apiMode: OAI, apiKey: "", defaultProvider: "",
        defaultModel: "", thinkingLevel: "off", ...model }, },
  });
  const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  const close = autoCleanup(async () => {
    try {
      await srv.close();
    } finally {
      await hub.close();
    }
  });
  return { hub, api: createHubApiClient(srv.url, HUB_TEST_ADMIN_TOKEN), close };
}

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv(ENV0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Model metadata registry, ETag cache, and live discovery", () => {
  it("normalizes IDs and resolves bundled offline snapshot defaults", async () => {
    for (const [raw, want] of [[`publishers/google/models/${G4C}`, [G4C]], ["gpt-4.1-2025-04-14", ["gpt-4.1"]],
      ["claude-sonnet-4-5-20250929", ["claude-sonnet-4-5", "claude-sonnet-4.5"]], ["openai/o3-2025-04-16", ["o3"]],
      ["openai/gpt-6.3-astra:batch", ["openai/gpt-6.3-astra", "gpt-6.3-astra"]],
    ] as const) eq(normalizeModelIdCandidates(raw), ac([...want]));

    const noNet = vi.fn().mockRejectedValue(new Error("offline"));
    const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-meta-"), metadataRegistryOptions: { fetcher: noNet as never } });
    const m3 = ac(PDF3);
    const xh = oc({ xhigh: "xhigh" });
    const ws = { nativeTools: { webSearch: true } };
    const row = (modelId: string, api: string, p: string | { baseUrl: string }, exp: Record<string, unknown>,
      allow?: boolean) => [{ modelId, api, ...(typeof p === "string" ? { preset: p } : p) }, exp, allow] as const;
    const cases = [row(G4C, VTX, VTX, { contextWindow: 1_048_576, maxTokens: 65_536, vision: true, reasoning: true,
          supportedThinkingLevels: LV3, modalities: ac(ALL_IN) }, false),
      row(G4N, GEM, "google", { supportedThinkingLevels: LV4, thinkingLevelMap: xh }, false),
      row(G4N, VTX, VTX, { supportedThinkingLevels: LV4, thinkingLevelMap: xh }, false),
      row("gemini-4-live", GEM, "google", { id: "gemini-4-live", name: "Gemini 4 Live", purpose: "live", protocolAdapter: "gemini-live" }),
      row("s3-pro-free", OAI, "fish-audio",
        { id: "s3-pro-free", name: "Fish Audio S3 Pro (Free)", purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"] }),
      row(G54, RESP, "openai", { contextWindow: 1_050_000, maxTokens: 128_000, reasoning: true, ...ws, modalities: m3 }, true),
      row("gpt-6.3-astra", RESP, "openai", {
        contextWindow: 1_050_000, maxTokens: 128_000, reasoning: true, ...ws, modalities: ac(ALL_IN),
        supportedThinkingLevels: [...LV4, "max"], thinkingLevels: LVL([...LV4, "max"]),
      }, true),
      row("gpt-6.3-astra", OAI, { baseUrl: "https://px.test/v1" }, {
        contextWindow: 1_050_000, maxTokens: 128_000, modalities: ac(ALL_IN), thinkingLevels: LVL([...LV4, "max"]),
      }, false),
      row("claude-opus-5", ANT, "anthropic", {
        contextWindow: 1_000_000, maxTokens: 128_000, ...ws, modalities: m3,
        supportedThinkingLevels: ["off", ...LV4, "max"], thinkingLevels: LVL(["off", ...LV4, "max"]),
      }, true),
      row("claude-fable-5-2", ANT, "anthropic", {
        contextWindow: 1_000_000, maxTokens: 128_000, ...ws, modalities: m3,
        supportedThinkingLevels: [...LV4, "max"], thinkingLevels: LVL([...LV4, "max"]),
      }, true),
      row("grok-4.6", OAI, { baseUrl: "https://px.test/v1" }, { contextWindow: 500_000, maxTokens: 500_000, modalities: m3 }, false),
      row("grok-4.3", OAI, { baseUrl: "https://px.test/v1" }, { contextWindow: 1_000_000, modalities: m3 }, false),
      row("gpt-4.1-2025-04-14", RESP, "openai",
        { contextWindow: 1_047_576, maxTokens: 32_768, reasoning: false, thinkingEnabled: false, ...ws }, true),
      row("claude-opus-4-6", ANT, "anthropic", {
        contextWindow: 1_000_000, maxTokens: 128_000, ...ws, modalities: m3,
        thinkingLevels: LVL(["off", ...LV3, "max"]),
      }, true),
      row(`openai/${G54}`, OAI, "openrouter", {}, true),
      row("openai/gpt-6.3-astra:batch", OAI, "openrouter", { contextWindow: 1_050_000, maxTokens: 128_000 }, true),
      row(G54, RESP, { baseUrl: "https://px.test/v1" },
        { contextWindow: 1_050_000, modalities: m3 }, false),];
    for (const [req, exp, allow] of cases) {
      const res = await mgr.resolveModelMetadata(req as never);
      expect(res.model, req.modelId).toMatchObject(exp);
      if (allow !== undefined) eq(res.nativeSearchAllowed, allow);
      if (!exp.nativeTools && !exp.purpose) expect(res.model.nativeTools).toBeUndefined();
      if (req.modelId === G4C) eq(res.allowedThinkingWireValues, ["off", "minimal", "low", "medium", "high", "xhigh"]);
      if ("preset" in req && req.preset === "openrouter") expect(res.model.contextWindow).toBeGreaterThanOrEqual(272_000);
    }
    expect(noNet).not.toHaveBeenCalled();
  });

  it("refreshes ETag cache, recovers corrupt/offline state, and enriches discovery", async () => {
    const dir = useTempDir("kulo-et-");
    writeFile(path.join(dir, "model-registry-cache.json"), "{bad");
    let calls = 0;
    const j200 = (b: unknown, etag: string) => new Response(JSON.stringify(b),
        { status: 200, headers: { "Content-Type": "application/json", etag } });
    const g9 = { id: "gpt-9", name: "G9", reasoning: true, modalities: { input: PDF3, output: ["text"] },
      limit: { context: 2_000_000, output: 256_000 } };
    const ll9 = { litellm_provider: "openai", mode: "chat", max_input_tokens: 2_000_000, max_output_tokens: 256_000,
      supports_web_search: true };
    const fetcher = vi.fn(async (u: RequestInfo | URL, i?: RequestInit) => {
      calls += 1;
      const inm = new Headers(i?.headers).get("if-none-match");
      if (String(u).includes("models.dev")) {
        return inm === '"e1"' ? new Response(null,
          { status: 304, headers: { etag: '"e1"' } }) : j200({ openai: { models: { "gpt-9": g9 } } }, '"e1"');
      }
      return inm === '"l1"' ? new Response(null, { status: 304, headers: { etag: '"l1"' } }) : j200({ "gpt-9": ll9 }, '"l1"');
    });

    const reg = new KuloModelMetadataRegistry({ stateDir: dir, fetcher: fetcher as never, refreshTtlMs: 60_000 });
    eq([reg.lookup(G54, { preset: "openai" })?.contextWindow, reg.lookup("gpt-9", { preset: "openai" })], [1_050_000, undefined]);
    match(await reg.refresh({ force: true }), { updated: true, fromCache: false, source: "remote" });
    match(reg.lookup("gpt-9", { preset: "openai" }),
      { contextWindow: 2_000_000, maxTokens: 256_000, webSearch: true, source: "models.dev" });
    const n1 = calls;
    match(await reg.refresh(), { updated: false, fromCache: true, source: "cache" });
    eq(calls, n1);

    const rel = new KuloModelMetadataRegistry({ stateDir: dir, fetcher: fetcher as never, refreshTtlMs: 0 });
    eq(rel.lookup("gpt-9", { preset: "openai" })?.contextWindow, 2_000_000);
    match(await rel.refresh(), { updated: false, fromCache: true, source: "cache" });

    const off = new KuloModelMetadataRegistry({ stateDir: dir,
      fetcher: vi.fn().mockRejectedValue(new Error("down")) as never, refreshTtlMs: 0 });
    eq([(await off.refresh({ force: true })).updated, off.lookup("gpt-9", { preset: "openai" })?.contextWindow], [false, 2_000_000]);

    // Route only this synthetic discovery through the stub, even with a process-wide proxy.
    stubEnv({ NO_PROXY: "openrouter.ai", no_proxy: "openrouter.ai" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(j200({ data: [{
        id: "v/mm", context_length: 512_000, top_provider: { max_completion_tokens: 32_768 },
        architecture: { input_modalities: ["text", "image", "file", "audio"], output_modalities: ["text"] }, supported_parameters: ["temperature", "reasoning"],
      }], }, '"d1"')));
    const disc = await new KuloProviderManager({ stateDir: useTempDir("kulo-or-") }).discoverModels({
      api: OAI, baseUrl: "https://openrouter.ai/api/v1", preset: "openrouter", apiKey: "ok",
    });
    match(disc.models[0], { id: "v/mm", contextWindow: 512_000, maxTokens: 32_768, modalities: ["text", "image", "pdf", "audio"], vision: true,
        reasoning: true, metadataSource: "provider-api" });
    expect(disc.models[0]?.nativeTools).toBeUndefined();
  });

  it("preserves exact input ceilings separately from total context and output capacity", () => {
    const catalog = buildNormalizedCatalog({ openai: { models: {
      sample: { limit: { context: 1_000_000, input: 512_000, output: 64_000 } },
      invalid: { limit: { context: 512_000, input: 1.5 } },
    } } }, { "second": { litellm_provider: "openai", mode: "chat", max_input_tokens: 524_288, max_output_tokens: 4096 } });
    match(catalog.providers.openai?.sample, { contextWindow: 1_000_000, maxInputTokens: 512_000, maxTokens: 64_000 });
    expect(catalog.models.invalid?.maxInputTokens).toBeUndefined();
    match(catalog.models.second, { maxInputTokens: 524_288, maxTokens: 4096 });
  });

  it("unions modalities, protects canonical models from resellers, and preserves LiteLLM on 304 partial refresh", async () => {
    const cat = buildNormalizedCatalog({
      xai: { models: { "grok-9": { id: "grok-9", canonical_model_id: "xai/grok-9", reasoning: true,
        modalities: { input: PDF3, output: ["text"] }, limit: { context: 500_000, output: 500_000 } } } },
      azure: { models: {
        "grok-9": { id: "grok-9", canonical_model_id: "xai/grok-9", reasoning: true,
          modalities: { input: ["text"], output: ["text"] }, limit: { context: 200_000, output: 8_192 } },
        "gpt-6.3-astra": { id: "gpt-6.3-astra", canonical_model_id: "openai/gpt-6.3-astra", reasoning: true,
          modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 1_050_000, output: 128_000 } },
      } },
      openai: { models: { "gpt-6.3-astra": { id: "gpt-6.3-astra", canonical_model_id: "openai/gpt-6.3-astra", reasoning: true,
        modalities: { input: ["text", "image", "pdf", "audio"], output: ["text"] }, limit: { context: 1_050_000, output: 128_000 } } } },
    }, {
      "gpt-6.3-astra": { litellm_provider: "openai", mode: "chat", max_input_tokens: 922_000, max_output_tokens: 128_000,
        supported_modalities: ["text", "image", "audio", "video"], supports_pdf_input: true, supports_video_input: true,
        supports_reasoning: true, supports_web_search: true },
      "azure/gpt-6.3-astra": { litellm_provider: "azure", mode: "chat", max_input_tokens: 922_000, max_output_tokens: 128_000,
        supports_vision: true, supports_pdf_input: true, supports_web_search: true },
      "lite-only-reasoner": { litellm_provider: "openai", mode: "chat", max_input_tokens: 400_000, max_output_tokens: 64_000,
        supports_reasoning: true, supports_none_reasoning_effort: false, supports_xhigh_reasoning_effort: true, supports_max_reasoning_effort: true },
    }, 100);
    eq(cat.providers.openai?.["gpt-6.3-astra"]?.inputModalities, ALL_IN);
    eq(cat.models["gpt-6.3-astra"]?.inputModalities, ALL_IN);
    eq(cat.providers.azure?.["gpt-6.3-astra"]?.inputModalities, PDF3);
    eq(cat.providers.azure?.["gpt-6.3-astra"]?.webSearch, true);
    match(cat.models["grok-9"], { contextWindow: 500_000, maxTokens: 500_000, inputModalities: PDF3 });
    match(cat.providers.openai?.["lite-only-reasoner"], {
      reasoningEfforts: [...LV4, "max"], reasoningAlwaysOn: true, source: "litellm",
    });

    const dir = useTempDir("kulo-p304-");
    let step = 0;
    const j200 = (b: unknown, etag: string) => new Response(JSON.stringify(b),
      { status: 200, headers: { "Content-Type": "application/json", etag } });
    const mdV1 = { openai: { models: { "gpt-9": { id: "gpt-9", reasoning: true,
      modalities: { input: ["text", "image", "audio", "pdf"], output: ["text"] }, limit: { context: 1_050_000, output: 128_000 } } } } };
    const mdV2 = { openai: { models: { "gpt-9": { id: "gpt-9", reasoning: true,
      modalities: { input: ["text", "image", "audio", "pdf"], output: ["text"] }, limit: { context: 1_200_000, output: 128_000 } } } } };
    const llV1 = {
      "gpt-9": { litellm_provider: "openai", mode: "chat", supports_video_input: true, supports_web_search: true },
      "lite-exclusive": { litellm_provider: "openai", mode: "chat", max_input_tokens: 500_000, max_output_tokens: 64_000, supports_video_input: true },
    };
    const llV2 = {
      "gpt-9": { litellm_provider: "openai", mode: "chat", supports_video_input: true, supports_pdf_input: true, supports_web_search: true },
      "lite-exclusive": { litellm_provider: "openai", mode: "chat", max_input_tokens: 600_000, max_output_tokens: 64_000, supports_video_input: true },
    };
    const fetcher = vi.fn(async (u: RequestInfo | URL) => {
      const isMd = String(u).includes("models.dev");
      if (step === 0) return isMd ? j200(mdV1, '"m1"') : j200(llV1, '"l1"');
      if (step === 1) return isMd ? j200(mdV2, '"m2"') : new Response(null, { status: 304, headers: { etag: '"l1"' } });
      return isMd ? new Response(null, { status: 304, headers: { etag: '"m2"' } }) : j200(llV2, '"l2"');
    });
    const reg = new KuloModelMetadataRegistry({ stateDir: dir, fetcher: fetcher as never, refreshTtlMs: 0 });
    await reg.refresh();
    eq(reg.lookup("gpt-9", { preset: "openai" })?.inputModalities, ALL_IN);
    eq(reg.lookup("lite-exclusive", { preset: "openai" })?.contextWindow, 500_000);
    // models.dev 200 + litellm 304 must preserve litellm-only models and video modality
    step = 1;
    await reg.refresh();
    match(reg.lookup("gpt-9", { preset: "openai" }), { contextWindow: 1_200_000, inputModalities: ALL_IN, webSearch: true });
    eq(reg.lookup("lite-exclusive", { preset: "openai" })?.contextWindow, 500_000);
    // models.dev 304 + litellm 200 must apply updated litellm fields
    step = 2;
    await reg.refresh();
    match(reg.lookup("gpt-9", { preset: "openai" }), { contextWindow: 1_200_000, inputModalities: ALL_IN, webSearch: true });
    eq(reg.lookup("lite-exclusive", { preset: "openai" })?.contextWindow, 600_000);
  });
});

describe("Model configuration workspace state machine", () => {
  const item = (id = "chat"): ProviderModelItem => ({
    id, name: id, contextWindow: 100_000, maxTokens: 8_000, modalities: ["text", "image"], vision: true, reasoning: false, supportedThinkingLevels: ["off"],
  });
  const conn = (id: string): ProviderCatalogItem => ({
    id, name: id, builtin: false, authenticated: true, authType: "api_key", supportsApiKey: true, supportsOAuth: false, api: OAI, baseUrl: P_URL, models: [item()],
  });

  async function mkCfg() {
    const { models } = createScriptedModels({ provider: "setup", modelId: "chat" });
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BG);
    await harness.root(BG, { agent: { model: { provider: "setup", modelId: "chat" } } });
    autoCleanup(() => harness.close(BG));
    const exProv = { id: EX, name: "Ex", api: OAI, baseUrl: P_URL,
      models: [{ id: "chat", contextWindow: 8_000, maxTokens: 4_000, modalities: ["text"] }] };
    const mVal = { ...resolveHubConfig().model, defaultModel: "chat", defaultProvider: EX, customProviders: [exProv] };
    const state = { providers: [conn(EX)],
      settings: { blocks: { model: { revision: 1, hasApiKey: false, value: mVal } } } as KuloSettingsView,
      failAfterCommit: false, committed: 0, savedKey: "",
    };
    const secrets = new Set([SECRET]);
    const discover = vi.fn<ModelConfigurationOptions["discover"]>(async () => ({ ok: true, models: [item()], latencyMs: 1 }));
    const probe = vi.fn<ModelConfigurationOptions["probe"]>(async (r) => ({
      ok: true, latencyMs: 2, baseUrl: r.baseUrl!, model: r.model!, availableModels: [], checkedAt: Date.now(), }));
    const saveProvider = vi.fn<ModelConfigurationOptions["saveProvider"]>(async (inp) => {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(ModelConfigurationDoc);
        if (doc.commits[inp.operationKey]) return;
        const mb = state.settings.blocks.model;
        if (mb.revision !== inp.expectedSettingsRevision) throw new Error("stale");
        mb.value.customProviders = [...(mb.value.customProviders ?? []).filter((p) => p.id !== inp.provider.id), inp.provider];
        mb.revision += 1;
        state.committed += 1;
        state.savedKey = inp.apiKey ?? "";
        doc.commits[inp.operationKey] = inp.commit;
      }, BG);
      if (state.failAfterCommit) {
        state.failAfterCommit = false;
        throw new Error("runtime fail");
      }
      return structuredClone(state.settings);
    });
    const opts: ModelConfigurationOptions = {
      harness, settings: () => state.settings, providers: async () => state.providers, discover, probe, saveProvider,
      redact: (t) => [...secrets].reduce((v, k) => v.split(k).join("[hidden]"), t),
      rememberSecrets: (vs) => vs.forEach((v) => secrets.add(v)),
    };
    const svc = new KuloModelConfiguration(opts);
    const cred = (d: ModelConfigurationDraft, apiKey = SECRET) =>
      svc.supplyCredential({ clientId: d.clientId, expectedRevision: d.revision, apiKey });
    const upd = (d: ModelConfigurationDraft, over: Record<string, unknown> = {}) =>
      svc.updateDraft({ clientId: d.clientId, draftId: d.id, expectedRevision: d.revision, provider: d.provider,
        selectedModelIds: ["chat"], ...over });
    const test = (d: ModelConfigurationDraft, cid: string, modelId = "chat") =>
      svc.test({ clientId: d.clientId, draftId: d.id, expectedRevision: d.revision, modelId, commandId: cid });
    const save = (d: ModelConfigurationDraft, cid: string) =>
      svc.save({ clientId: d.clientId, draftId: d.id, expectedRevision: d.revision, commandId: cid });
    const prep = (p: Parameters<KuloModelConfiguration["prepare"]>[0]) => svc.prepare(p);
    const disc = (d: ModelConfigurationDraft) => svc.discover(d.clientId, d.revision, d.id);
    const ws = (id: string) => svc.workspace(id);
    const fresh = () => prep({ clientId: "win-a", name: "Ex", baseUrl: P_URL });
    const selected = async () => {
      let d = await fresh();
      d = await cred(d);
      d = await svc.discover(d.clientId, d.revision);
      return upd(d, { defaultModelId: "chat" });
    };
    return { harness, svc, opts, state, discover, probe, saveProvider,
      prep, cred, upd, test, save, disc, ws, fresh, selected,
      docJson: async () => JSON.stringify(await harness.snapshot(ModelConfigurationDoc, BG)),
    };
  }

  it("keeps the selected direct app when registering local models or editing an existing API", async () => {
    const f = await mkCfg();
    const model = f.state.settings.blocks.model;
    const mainBrain = { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "neon", thinkingLevel: "medium" } as const;
    model.value.mainBrain = mainBrain;
    const edit = await f.prep({ clientId: "existing", providerId: EX });
    expect(edit.defaultModelId).toBeUndefined();
    const saved = await f.save(edit, "keep-api");
    expect(saved.defaultModelId).toBeUndefined();
    model.value.defaultModel = "";
    model.value.defaultProvider = "";
    const input = { name: "Local", baseUrl: "http://127.0.0.1:9/v1", commandId: "register" };
    expect((await f.svc.registerLocalProvider(input)).defaultModelId).toBeUndefined();
    expect((await f.svc.registerLocalProvider({ ...input, commandId: "choose", setDefaultModelId: "chat" })).defaultModelId).toBe("chat");
    expect(f.probe).not.toHaveBeenCalled();
    const draft = await f.selected();
    model.value.mainBrain = { ...mainBrain, clientId: "antigravity:other" };
    model.revision++;
    await rejC(f.save(draft, "changed-app"), "model_settings_changed");
  });

  it("isolates drafts, enforces preset/Google/endpoint/credential guards, and scrubs echoes", async () => {
    const f = await mkCfg();
    const ant = await f.prep({ clientId: "win-a", preset: "anthropic" });
    match(ant.provider,
      { name: "Claude", api: ANT, baseUrl: "https://api.anthropic.com", preset: "anthropic" });
    expect(ant.provider.id).toMatch(/^api-/);
    eq([(await f.ws("win-a")).presets?.some((p) => p.id === "google"), (await f.ws("win-b")).draft], [true, undefined]);

    const ex = await f.prep({ clientId: "win-a", providerId: EX });
    eq((await f.ws("win-a")).drafts?.map((d) => d.id), ac([ant.id, ex.id]));
    await rejC(f.prep({ clientId: "win-a", providerId: EX }), "model_draft_exists");
    await rejC(f.prep({ clientId: "win-b", providerId: "openai" }), "model_provider_not_custom");
    const race = { provider: { ...ant.provider, name: "Up" }, selectedModelIds: [] };
    eq((await Promise.allSettled([f.upd(ant, race), f.upd(ant, race)])).map((r) => r.status).sort(), ["fulfilled", "rejected"]);

    let v = await f.prep({ clientId: "win-g", preset: VTX });
    const vUpd = (m: Record<string, unknown>) => f.upd(v, {
      provider: { ...v.provider, models: [{ id: G4N, contextWindow: 1_048_576, maxTokens: 65_536, ...m }] },
      selectedModelIds: [G4N],
    });
    v = await vUpd({ thinkingLevels: LVL(["xhigh"]) });
    eq(v.provider.models[0]?.thinkingLevels, LVL(["xhigh"]));
    await rejC(vUpd({ thinkingLevels: LVL(["max"]) }), "invalid_model_thinking");
    await rejC(vUpd({ nativeTools: { webSearch: true } }), "invalid_model_native_tools");

    let ep = await f.prep({ clientId: "win-c", name: "Ep", baseUrl: P_URL });
    ep = await f.cred(ep);
    expect(ep.hasCredential).toBe(true);
    expect(JSON.stringify(ep)).not.toContain(SECRET);
    expect(await f.docJson()).not.toContain(SECRET);
    eq((await new KuloModelConfiguration(f.opts).workspace(ep.clientId)).draft?.hasCredential, false);
    ep = await f.upd(ep,
      { provider: { ...ep.provider, baseUrl: "https://other.test/v1" }, selectedModelIds: [] });
    expect(ep.hasCredential).toBe(false);
    await f.svc.discover(ep.clientId, ep.revision);
    expect(f.discover).toHaveBeenLastCalledWith(expect.not.objectContaining({ apiKey: SECRET }));

    const badP = (p: unknown) => f.upd(ep, { provider: p as CustomProviderConfig, selectedModelIds: [] });
    for (const [patch, code] of [[{ apiKey: SECRET }, "invalid_model_provider_field"],
      [{ baseUrl: "https://u:p@p.test/v1" }, "invalid_model_endpoint"],
      [{ baseUrl: `${P_URL}?k=v` }, "invalid_model_endpoint"],
      [{ models: [{ id: "chat", contextWindow: 10, maxTokens: 20 }] }, "invalid_model_capacity"],
    ] as const) await rejC(badP({ ...ep.provider, ...patch }), code);

    const exD = await f.disc(ex);
    eq([exD.provider.models[0]?.contextWindow, exD.candidates[0]?.catalogModel?.contextWindow, exD.verifications,
      f.probe.mock.calls.length], [8_000, 100_000, [], 0]);

    f.probe.mockRejectedValueOnce(new Error(`echo ${SECRET}`));
    const echoT = await f.test(exD, "echo");
    expect(echoT.verification.error).not.toContain(SECRET);
    f.discover.mockResolvedValueOnce({ ok: true, latencyMs: 1, models: [{ ...item(), name: `echo ${SECRET}` }] });
    await rejC(f.disc(echoT.draft), "model_catalog_contains_secret");
    expect(await f.docJson()).not.toContain(SECRET);
  });

  it("enforces idempotent testing, atomic saves, recovery replay, and stale-target checks", async () => {
    const f = await mkCfg();
    let u = await f.fresh();
    u = await f.svc.discover(u.clientId, u.revision);
    u = await f.upd(u);
    await rejC(f.test(u, "u1"), "model_test_credential_required");
    expect(f.probe).not.toHaveBeenCalled();

    const f2 = await mkCfg();
    let d = await f2.selected();
    const [tA, tB] = await Promise.all([f2.test(d, "t1"), f2.test(d, "t1")]);
    match(tA.verification, { kind: "text-call", modelId: "chat", ok: true });
    eq([tB.verification, f2.probe.mock.calls.length, Object.keys(tA.verification).includes("contextWindow")], [tA.verification, 1, false]);
    await rejC(f2.test(tA.draft, "t2", "other"), "model_not_selected");

    f2.probe.mockResolvedValueOnce({ ok: false, latencyMs: 1, baseUrl: d.provider.baseUrl, model: "chat",
      availableModels: [], checkedAt: Date.now(), error: "down" });
    d = (await f2.test(tA.draft, "t3")).draft;
    eq(d.verifications, [oc({ ok: false })]);
    d = await f2.upd(d,
      { provider: { ...d.provider, models: [{ ...d.provider.models[0]!, contextWindow: 90_000 }] }, defaultModelId: "chat" });
    eq(d.verifications, []);

    const [s1, s2] = await Promise.all([f2.save(d, "s1"), f2.save(d, "s1")]);
    eq([s1, f2.state.committed, f2.state.savedKey, (await f2.ws(d.clientId)).draft], [s2, 1, SECRET, undefined]);
    match(s1, { modelIds: ["chat"], defaultModelId: "chat" });
    expect(await f2.docJson()).not.toContain(SECRET);

    const f3 = await mkCfg();
    const d3 = await f3.selected();
    f3.state.failAfterCommit = true;
    await rejC(f3.save(d3, "rec"), "model_configuration_save_failed");
    const recSaved = await f3.save(d3, "rec");
    const commitsLeft = Object.keys((await f3.harness.snapshot(ModelConfigurationDoc, BG))?.commits ?? {}).length;
    eq([recSaved.modelIds, f3.state.committed, commitsLeft], [["chat"], 1, 0]);

    for (const mode of ["clean", "keep", "keep-cred"] as const) {
      const fx = await mkCfg();
      const dx = await fx.selected();
      const orig = fx.harness.commit.bind(fx.harness);
      let failed = false;
      const spy = vi.spyOn(fx.harness, "commit").mockImplementation(async (...args) => {
        const doc = await fx.harness.snapshot(ModelConfigurationDoc, BG);
        const hasRec = Object.values(doc?.receipts ?? {}).some((r) => "providerId" in r.result);
        if (!failed && hasRec && doc?.drafts[dx.id]) {
          failed = true;
          throw new Error("cleanup fail");
        }
        return orig(...args);
      });
      await expect(fx.save(dx, `c-${mode}`)).rejects.toThrow("cleanup fail");
      spy.mockRestore();
      if (mode === "clean") {
        eq([(await fx.save(dx, `c-${mode}`)).providerId, fx.saveProvider.mock.calls.length, (await fx.ws(dx.clientId)).draft], [dx.provider.id, 1, undefined]);
      } else {
        let nw = await fx.upd(dx, { provider: { ...dx.provider, name: "Newer" }, selectedModelIds: dx.selectedModelIds });
        if (mode === "keep-cred") nw = await fx.cred(nw, "newer-k");
        eq((await fx.save(dx, `c-${mode}`)).providerId, dx.provider.id);
        match((await fx.ws(dx.clientId)).draft,
          { id: dx.id, revision: nw.revision, provider: { name: "Newer" }, hasCredential: mode === "keep-cred" });
      }
    }

    const f4 = await mkCfg();
    const dA = await f4.selected();
    let dB = await f4.prep({ clientId: "win-a", providerId: EX });
    dB = await f4.upd(dB,
      { provider: { ...dB.provider, models: [{ id: "chat", contextWindow: 128_000, maxTokens: 16_000, modalities: ["text", "image"] }] } });
    await rejC(f4.upd(dA, { defaultModelId: "other" }), "invalid_default_model");
    await f4.save(dA, "sa");
    eq((await f4.save(dB, "sb")).providerId, EX);
    let st = await f4.prep({ clientId: "win-a", providerId: EX });
    st = await f4.upd(st);
    const mb = f4.state.settings.blocks.model;
    mb.value.customProviders = mb.value.customProviders!.map((p) => (p.id === EX ? { ...p, name: "Edited" } : p));
    mb.revision += 1;
    await rejC(f4.save(st, "ss"), "model_settings_changed");
  });
});

describe("Authenticated Hub HTTP config, modalities, resolve-model, and calibration", () => {
  it("handles HTTP config, resolve-model, and 5-modality round-trip + legacy migration", async () => {
    const up = await createMockHttpServer({ "/v1/models": { data: [{ id: "local-chat", context_length: 32_000, max_output_tokens: 4096 }] } });
    const dir = useTempDir("kulo-hm-");
    const f = await openRealHttp(dir, { gatewayModels: [{ id: "old-vis", vision: true }, { id: "old-txt", vision: false }] });

    eq((await f.api.get("/api/settings/model-configuration?clientId=c1", { token: null })).status, 401);
    const req = async <T>(p: string, body?: Record<string, unknown>, method = body ? "POST" : "GET") => {
      const r = await f.api.request<T>(method, `/api/settings/model-configuration${p}`, body ? { body: { clientId: "c1", ...body } } : {});
      expect(r.status, r.text).toBe(200);
      expect(r.text).not.toContain(SECRET);
      return r.data;
    };
    let d = await req<ModelConfigurationDraft>("/prepare", { name: "Local", api: OAI, baseUrl: `${up.origin}/v1` });
    expect(d.provider.id).toMatch(/^api-/);
    d = await req<ModelConfigurationDraft>("/credential", { expectedRevision: d.revision, apiKey: SECRET });
    d = await req<ModelConfigurationDraft>("/discover", { expectedRevision: d.revision });
    expect(up.requests.some((r) => r.pathname === "/v1/models" && r.headers.authorization === `Bearer ${SECRET}`)).toBe(true);
    d = await req<ModelConfigurationDraft>("/draft",
      { expectedRevision: d.revision, provider: d.provider, selectedModelIds: ["local-chat"], defaultModelId: "local-chat" }, "PUT");
    const env = { expectedRevision: d.revision, commandId: "save-once" };
    const saved = await req<ModelConfigurationSaveResult>("/save", env);
    eq(await req<ModelConfigurationSaveResult>("/save", env), saved);
    match(f.hub.getSettingsView().blocks.model.value, { defaultProvider: d.provider.id, defaultModel: "local-chat" });
    const cat = await f.hub.listProviders();
    eq([cat.find((p) => p.id === d.provider.id)?.authenticated, cat.some((p) => p.id === "openai" && p.builtin)], [true, true]);
    eq([(await req<ModelConfigurationWorkspace>("?clientId=c1")).draft,
      up.requests.every((r) => !r.pathname.includes("chat/completions"))], [undefined, true]);

    const resM = await f.api.post<ResolveModelMetadataResponse>("/api/providers/resolve-model",
      { modelId: G54, api: RESP, preset: "openai" });
    eq([resM.status, resM.data.nativeSearchAllowed], [200, true]);
    match(resM.data.model, { id: G54, contextWindow: 1_050_000, maxTokens: 128_000, nativeTools: { webSearch: true } });

    const getS = async (api = f.api) => (await api.get<KuloSettingsView>("/api/settings")).data;
    const prev = await getS();
    eq(prev.blocks.model.value.gatewayModels, [{ id: "old-vis", vision: true, modalities: ["text", "image"] },
      { id: "old-txt", vision: false, modalities: ["text"] },
    ]);
    const mod = await f.api.post<{ settings: KuloSettingsView }>("/api/settings/model", {
      expectedRevision: prev.blocks.model.revision,
      value: {
        ...prev.blocks.model.value,
        gatewayModels: [
          { id: "ap", vision: true, modalities: ["audio", "pdf", "audio", "future"] },
          { id: "all5", vision: false, modalities: ALL_IN },
          { id: "empty", vision: true, modalities: [] },
        ],
        customProviders: [{ id: "api-5", name: "5", api: OAI, baseUrl: "http://127.0.0.1:9/v1",
          models: [{ id: "c5", modalities: ALL_IN, vision: false }] }],
      },
    });
    eq(mod.data.settings.blocks.model.value.gatewayModels, [
      { id: "ap", vision: false, modalities: ["audio", "pdf"] },
      { id: "all5", vision: true, modalities: ALL_IN },
      { id: "empty", vision: false, modalities: ["text"] },
    ]);
    const checkAll5 = async (s: KuloSettingsView, api = f.api) => {
      match(s.blocks.model.value.customProviders?.[0]?.models[0], { modalities: ALL_IN, vision: true });
      const ps = (await api.get<{ providers: ProviderCatalogItem[] }>("/api/providers")).data.providers;
      match(ps.find((p) => p.id === "api-5")?.models[0], { modalities: ALL_IN, vision: true });
    };
    await checkAll5(mod.data.settings);
    await f.close();

    const f2 = await openRealHttp(dir);
    const rest = await getS(f2.api);
    match(rest.blocks.model.value.gatewayModels?.[1], { id: "all5", modalities: ALL_IN, vision: true });
    await checkAll5(rest, f2.api);
  }, 60_000);

  it("prepares per-window cards and calibrates/undoes/guards multi-provider metadata", async () => {
    const baseM = { contextWindow: 256_000, maxTokens: 64_000, reasoning: false,
      thinkingEnabled: false,
      vision: false, modalities: ["text"] as ModelModality[] };
    const cal = (u: unknown[]) => toolTurn("kulo_model_calibrate", { updates_json: JSON.stringify(u) });
    const badCal: Array<[string, string, Record<string, unknown>, string]> = [
      ["api-v", G4C, { thinkingLevels: LVL(["max"]) }, "Google API 不支持思考强度映射值「max」"],
      ["api-o", G54, { baseUrl: "https://evil.test" }, "不允许修改字段：baseUrl"],
      ["api-v", G4C, { nativeTools: { webSearch: true } }, "Google API 不支持将原生联网搜索与智能体函数工具同时使用"],
      ["api-o", "missing", { contextWindow: 128_000 }, "不存在已添加的模型「missing」"],
    ];
    const goodCal = [
      { providerId: "api-v", id: G4C,
        label: `Google Vertex AI · ${G4C}`, patch: { contextWindow: 1_048_576, maxTokens: 65_536, modalities: ALL_IN, reasoning: true, thinkingEnabled: true, thinkingLevels: LVL(LV3) } },
      { providerId: "api-o", id: G54,
        label: `OpenAI / Codex · ${G54}`, patch: { contextWindow: 1_050_000, maxTokens: 128_000, modalities: PDF3, reasoning: true, thinkingEnabled: true } },
    ] as const;
    const turns = [
      toolTurn("kulo_model_configuration_read", {}),
      toolTurn("kulo_model_configuration_prepare", { preset: "anthropic" }),
      toolTurn("kulo_model_metadata_lookup", {}),
      ...badCal.map(([providerId, id, patch]) => cal([{ providerId, models: [{ id, patch }] }])),
      cal(goodCal.map(({ providerId, id, patch }) => ({ providerId, models: [{ id, patch }] }))),
      textTurn("ok"),
    ];
    const log: string[] = [];
    let idx = 0;
    const f = await createHubFixture({
      prefix: "kulo-mc-", http: true, withTitleRouter: true, modelId: "settings-test",
      respond: (ctx) => {
        for (const m of ctx.messages) if (m.role === "toolResult") log.push(toolResultText(m));
        return turns[Math.min(idx++, turns.length - 1)]!;
      },
      config: {
        model: {
          customProviders: [
            { id: "api-v", name: "Google Vertex AI", preset: VTX, api: VTX,
              baseUrl: "https://aiplatform.googleapis.com",
              vertexProject: "demo-p", vertexLocation: "global", models: [{ id: G4C, name: "G4C", ...baseM }] },
            { id: "api-o", name: "OpenAI / Codex", preset: "openai", api: RESP,
              baseUrl: "https://api.openai.com/v1",
              models: [{ id: G54, name: "G54", ...baseM }] },
          ],
        },
      },
    });
    const resolvedV: ResolveModelMetadataResponse = {
      model: { id: G4C, name: "G4C", api: VTX, ...goodCal[0].patch, vision: true,
        supportedThinkingLevels: LV3,
        metadataSource: "models.dev" },
      allowedThinkingWireValues: ["off", "minimal", "low", "medium", "high", "xhigh"], nativeSearchAllowed: false,
    };
    const resolvedO: ResolveModelMetadataResponse = {
      model: { id: G54, name: "G54", api: RESP, ...goodCal[1].patch, vision: true,
        supportedThinkingLevels: ["off", ...LV4],
        nativeTools: { webSearch: true }, metadataSource: "models.dev" },
      nativeSearchAllowed: true,
    };
    vi.spyOn(f.hub, "resolveModelMetadata").mockImplementation(async (r) => (r.modelId === G4C ? resolvedV : resolvedO));

    await f.hub.settingsAssistant.send("cal",
      { module: "models", clientId: "agent-c", appearance: "dark", hasUnsavedChanges: false }, "cal-1");
    await vi.waitFor(async () => {
      expect(idx).toBeGreaterThanOrEqual(turns.length);
      expect((await f.hub.settingsAssistant.getSnapshot()).live.busy).toBe(false);
    }, { timeout: 10_000, interval: 25 });

    const wsGet = (cid: string) => f.api!.get<ModelConfigurationWorkspace>(`/api/settings/model-configuration?clientId=${cid}`);
    match((await wsGet("agent-c")).data.draft, {
      clientId: "agent-c", provider: { api: ANT, baseUrl: "https://api.anthropic.com",
        preset: "anthropic" }, selectedModelIds: [],
    });
    expect((await wsGet("other")).data.draft).toBeUndefined();

    const errs = log.join("\n");
    for (const [, , , want] of badCal) expect(errs).toContain(want);
    const cur = (id: string) => f.hub.getSettingsView().blocks.model.value.customProviders?.find((p) => p.id === id)?.models[0];
    const act = (await f.hub.settingsAssistant.getSnapshot()).actions.find((a) => a.status === "pending" && a.requiresConfirmation)!;
    for (const { providerId } of goodCal) match(cur(providerId), { contextWindow: 256_000, maxTokens: 64_000 });
    await f.hub.settingsAssistant.decide(act.id, "confirm", "agent-c");
    for (const { providerId, label, patch } of goodCal) {
      match(cur(providerId),
        { contextWindow: patch.contextWindow, maxTokens: patch.maxTokens, modalities: patch.modalities, vision: true, reasoning: true });
      expect(act.changes.join("\n")).toContain(label);
    }
    await f.hub.settingsAssistant.decide(act.id, "undo", "agent-c");
    for (const { providerId } of goodCal) {
      match(cur(providerId), { contextWindow: 256_000, maxTokens: 64_000, reasoning: false, modalities: ["text"] });
    }
  }, 30_000);
});
