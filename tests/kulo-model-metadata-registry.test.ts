import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type {
  CustomProviderConfig, KuloSettingsView, ModelConfigurationDraft,
  ModelConfigurationSaveResult, ModelConfigurationWorkspace, ModelModality,
  ProviderCatalogItem, ProviderModelItem, ResolveModelMetadataResponse,
} from "@kulo/protocol";
import { KuloProviderManager, resolveHubConfig, startKuloHubServer, type KuloModelConfig } from "@kulo/hub";
import {
  KuloModelConfiguration, ModelConfigurationDoc, type ModelConfigurationOptions,
} from "../packages/hub/src/model-configuration.js";
import { normalizeModelIdCandidates } from "../packages/hub/src/model-metadata-parser.js";
import { KuloModelMetadataRegistry } from "../packages/hub/src/model-metadata-registry.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const SECRET = "syn-mcfg-secret-42";
const ALL_IN: ModelModality[] = ["text", "image", "audio", "video", "pdf"];
const PDF3: ModelModality[] = ["text", "image", "pdf"];
const LV3 = ["low", "medium", "high"];
const LV4 = ["low", "medium", "high", "xhigh"];
const LVL = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
const ENV0 = Object.fromEntries(
  ["KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY", "KULO_HINDSIGHT_API_KEY"].map((k) => [k, ""]),
);

async function openHttpHub(opts: { stateDir?: string, real?: boolean, model?: Partial<KuloModelConfig> } = {}) {
  const stateDir = opts.stateDir ?? useTempDir("kulo-mc-");
  const faux = fauxProvider({ provider: "openai", models: [{ id: "settings-test" }] });
  const models = createModels();
  models.setProvider(routeSettingsTitleRequests(faux));
  const hub = await openTestHub({
    ...(!opts.real ? { models } : {}),
    config: {
      authToken: HUB_TEST_ADMIN_TOKEN, stateDir,
      identityDir: path.join(stateDir, "id"), localEnvRoot: path.join(stateDir, "rt"),
      enableLocalEnv: false, memory: { ...resolveHubConfig().memory, enabled: false }, watchdogMinutes: 0,
      model: {
        baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", apiKey: "",
        defaultProvider: opts.real ? "" : "openai", defaultModel: opts.real ? "" : "settings-test",
        thinkingLevel: "off", ...opts.model,
      },
    },
  });
  const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  const close = async () => {
    try {
      await srv.close();
    } finally {
      await hub.close();
    }
  };
  registerCleanup(close);
  return { hub, faux, api: createHubApiClient(srv.url, HUB_TEST_ADMIN_TOKEN), close };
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
    expect(normalizeModelIdCandidates("publishers/google/models/gemini-4-carbon")).toContain("gemini-4-carbon");
    expect(normalizeModelIdCandidates("gpt-4.1-2025-04-14")).toContain("gpt-4.1");
    expect(normalizeModelIdCandidates("claude-sonnet-4-5-20250929"))
      .toEqual(expect.arrayContaining(["claude-sonnet-4-5", "claude-sonnet-4.5"]));
    expect(normalizeModelIdCandidates("openai/o3-2025-04-16")).toContain("o3");

    const noNet = vi.fn().mockRejectedValue(new Error("offline"));
    const mgr = new KuloProviderManager({
      stateDir: useTempDir("kulo-meta-"), metadataRegistryOptions: { fetcher: noNet as never },
    });
    const m3 = expect.arrayContaining(PDF3);
    const xh = expect.objectContaining({ xhigh: "xhigh" });
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, boolean?]> = [
      [{ modelId: "gemini-4-carbon", api: "google-vertex", preset: "google-vertex" }, {
        contextWindow: 1_048_576, maxTokens: 65_536, vision: true, reasoning: true,
        supportedThinkingLevels: LV3, modalities: expect.arrayContaining(ALL_IN),
      }, false],
      [{ modelId: "gemini-4-neon", api: "google-generative-ai", preset: "google" },
        { supportedThinkingLevels: LV4, thinkingLevelMap: xh }, false],
      [{ modelId: "gemini-4-neon", api: "google-vertex", preset: "google-vertex" },
        { supportedThinkingLevels: LV4, thinkingLevelMap: xh }, false],
      [{ modelId: "gemini-4-live", api: "google-generative-ai", preset: "google" },
        { id: "gemini-4-live", name: "Gemini 4 Live", purpose: "live", protocolAdapter: "gemini-live" }],
      [{ modelId: "s3-pro-free", api: "openai-completions", preset: "fish-audio" }, {
        id: "s3-pro-free", name: "Fish Audio S3 Pro (Free)",
        purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"],
      }],
      [{ modelId: "gpt-5.4", api: "openai-responses", preset: "openai" }, {
        contextWindow: 1_050_000, maxTokens: 128_000, reasoning: true,
        nativeTools: { webSearch: true }, modalities: m3,
      }, true],
      [{ modelId: "gpt-4.1-2025-04-14", api: "openai-responses", preset: "openai" }, {
        contextWindow: 1_047_576, maxTokens: 32_768, reasoning: false,
        thinkingEnabled: false, nativeTools: { webSearch: true },
      }, true],
      [{ modelId: "claude-opus-4-6", api: "anthropic-messages", preset: "anthropic" },
        { contextWindow: 1_000_000, maxTokens: 128_000, nativeTools: { webSearch: true }, modalities: m3 }, true],
      [{ modelId: "openai/gpt-5.4", api: "openai-completions", preset: "openrouter" }, {}, true],
      [{ modelId: "gpt-5.4", api: "openai-responses", baseUrl: "https://proxy.example.com/v1" },
        { contextWindow: 1_050_000, modalities: m3 }, false],
    ];
    for (const [req, exp, allow] of cases) {
      const res = await mgr.resolveModelMetadata(req as never);
      expect(res.model, String(req.modelId)).toMatchObject(exp);
      if (allow !== undefined) expect(res.nativeSearchAllowed).toBe(allow);
      if (!exp.nativeTools && !exp.purpose) expect(res.model.nativeTools).toBeUndefined();
      if (req.modelId === "gemini-4-carbon") {
        expect(res.allowedThinkingWireValues).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
      }
      if (req.preset === "openrouter") expect(res.model.contextWindow).toBeGreaterThanOrEqual(272_000);
    }
    expect(noNet).not.toHaveBeenCalled();
  });

  it("refreshes ETag cache, recovers corrupt/offline state, and enriches discovery", async () => {
    const dir = useTempDir("kulo-et-");
    fs.writeFileSync(path.join(dir, "model-registry-cache.json"), "{bad", "utf8");
    let calls = 0;
    const j200 = (b: unknown, etag: string) =>
      new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json", etag } });
    const g9 = {
      id: "gpt-9", name: "G9", reasoning: true,
      modalities: { input: PDF3, output: ["text"] }, limit: { context: 2_000_000, output: 256_000 },
    };
    const ll9 = {
      litellm_provider: "openai", mode: "chat", max_input_tokens: 2_000_000,
      max_output_tokens: 256_000, supports_web_search: true,
    };
    const fetcher = vi.fn(async (u: RequestInfo | URL, i?: RequestInit) => {
      calls += 1;
      const inm = new Headers(i?.headers).get("if-none-match");
      if (String(u).includes("models.dev")) {
        if (inm === '"e1"') return new Response(null, { status: 304, headers: { etag: '"e1"' } });
        return j200({ openai: { models: { "gpt-9": g9 } } }, '"e1"');
      }
      if (inm === '"l1"') return new Response(null, { status: 304, headers: { etag: '"l1"' } });
      return j200({ "gpt-9": ll9 }, '"l1"');
    });

    const reg = new KuloModelMetadataRegistry({ stateDir: dir, fetcher: fetcher as never, refreshTtlMs: 60_000 });
    expect(reg.lookup("gpt-5.4", { preset: "openai" })?.contextWindow).toBe(1_050_000);
    expect(reg.lookup("gpt-9", { preset: "openai" })).toBeUndefined();
    expect(await reg.refresh({ force: true })).toMatchObject({ updated: true, fromCache: false, source: "remote" });
    expect(reg.lookup("gpt-9", { preset: "openai" }))
      .toMatchObject({ contextWindow: 2_000_000, maxTokens: 256_000, webSearch: true, source: "models.dev" });
    const n1 = calls;
    expect(await reg.refresh()).toMatchObject({ updated: false, fromCache: true, source: "cache" });
    expect(calls).toBe(n1);

    const rel = new KuloModelMetadataRegistry({ stateDir: dir, fetcher: fetcher as never, refreshTtlMs: 0 });
    expect(rel.lookup("gpt-9", { preset: "openai" })?.contextWindow).toBe(2_000_000);
    expect(await rel.refresh()).toMatchObject({ updated: false, fromCache: true, source: "cache" });

    const off = new KuloModelMetadataRegistry({
      stateDir: dir, fetcher: vi.fn().mockRejectedValue(new Error("down")) as never, refreshTtlMs: 0,
    });
    expect((await off.refresh({ force: true })).updated).toBe(false);
    expect(off.lookup("gpt-9", { preset: "openai" })?.contextWindow).toBe(2_000_000);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(j200({
      data: [{
        id: "vendor/mm", context_length: 512_000, top_provider: { max_completion_tokens: 32_768 },
        architecture: { input_modalities: PDF3, output_modalities: ["text"] },
        supported_parameters: ["temperature", "reasoning"],
      }],
    }, '"d1"')));
    const disc = await new KuloProviderManager({ stateDir: useTempDir("kulo-or-") }).discoverModels({
      api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", preset: "openrouter", apiKey: "ok",
    });
    expect(disc.models[0]).toMatchObject({
      id: "vendor/mm", contextWindow: 512_000, maxTokens: 32_768,
      modalities: PDF3, vision: true, reasoning: true, metadataSource: "provider-api",
    });
    expect(disc.models[0]?.nativeTools).toBeUndefined();
  });
});

describe("Model configuration workspace state machine", () => {
  const item = (id = "chat"): ProviderModelItem => ({
    id, name: id, contextWindow: 100_000, maxTokens: 8_000,
    modalities: ["text", "image"], vision: true, reasoning: false, supportedThinkingLevels: ["off"],
  });
  const conn = (id: string): ProviderCatalogItem => ({
    id, name: id, builtin: false, authenticated: true, authType: "api_key", supportsApiKey: true,
    supportsOAuth: false, api: "openai-completions", baseUrl: "https://provider.example/v1", models: [item()],
  });
  const credD = (svc: KuloModelConfiguration, d: ModelConfigurationDraft, apiKey = SECRET) =>
    svc.supplyCredential({ clientId: d.clientId, expectedRevision: d.revision, apiKey });
  const updD = (svc: KuloModelConfiguration, d: ModelConfigurationDraft, over: Record<string, unknown> = {}) =>
    svc.updateDraft({
      clientId: d.clientId, draftId: d.id, expectedRevision: d.revision,
      provider: d.provider, selectedModelIds: ["chat"], ...over,
    });
  const testD = (svc: KuloModelConfiguration, d: ModelConfigurationDraft, cid: string, modelId = "chat") =>
    svc.test({ clientId: d.clientId, draftId: d.id, expectedRevision: d.revision, modelId, commandId: cid });
  const saveD = (svc: KuloModelConfiguration, d: ModelConfigurationDraft, cid: string) =>
    svc.save({ clientId: d.clientId, draftId: d.id, expectedRevision: d.revision, commandId: cid });

  async function mkCfg() {
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "setup", models: [{ id: "chat" }] }).provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "setup", modelId: "chat" } } });
    registerCleanup(() => harness.close(BACKGROUND_CONTEXT));
    const exProv = {
      id: "api-existing", name: "Existing", api: "openai-completions", baseUrl: "https://provider.example/v1",
      models: [{ id: "chat", contextWindow: 8_000, maxTokens: 4_000, modalities: ["text"] }],
    };
    const mVal = {
      ...resolveHubConfig().model, defaultModel: "chat", defaultProvider: "api-existing", customProviders: [exProv],
    };
    const state = {
      providers: [conn("api-existing")],
      settings: { blocks: { model: { revision: 1, hasApiKey: false, value: mVal } } } as KuloSettingsView,
      failAfterCommit: false, committed: 0, savedKey: "",
    };
    const secrets = new Set([SECRET]);
    const discover = vi.fn<ModelConfigurationOptions["discover"]>(async () => ({ ok: true, models: [item()], latencyMs: 1 }));
    const probe = vi.fn<ModelConfigurationOptions["probe"]>(async (r) => ({
      ok: true, latencyMs: 2, baseUrl: r.baseUrl!, model: r.model!, availableModels: [], checkedAt: Date.now(),
    }));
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
      }, BACKGROUND_CONTEXT);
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
    const fresh = () => svc.prepare({ clientId: "win-a", name: "Ex", baseUrl: "https://provider.example/v1" });
    const selected = async () => {
      let d = await fresh();
      d = await credD(svc, d);
      d = await svc.discover(d.clientId, d.revision);
      return updD(svc, d, { defaultModelId: "chat" });
    };
    const docJson = async () => JSON.stringify(await harness.snapshot(ModelConfigurationDoc, BACKGROUND_CONTEXT));
    return { harness, svc, opts, state, discover, probe, saveProvider, fresh, selected, docJson };
  }

  it("isolates drafts, enforces preset/Google/endpoint/credential guards, and scrubs echoes", async () => {
    const f = await mkCfg();
    const ant = await f.svc.prepare({ clientId: "win-a", preset: "anthropic" });
    expect(ant.provider).toMatchObject({
      name: "Claude", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", preset: "anthropic",
    });
    expect(ant.provider.id).toMatch(/^api-/);
    expect((await f.svc.workspace("win-a")).presets?.some((p) => p.id === "google")).toBe(true);
    expect((await f.svc.workspace("win-b")).draft).toBeUndefined();

    const ex = await f.svc.prepare({ clientId: "win-a", providerId: "api-existing" });
    expect((await f.svc.workspace("win-a")).drafts?.map((d) => d.id)).toEqual(expect.arrayContaining([ant.id, ex.id]));
    await expect(f.svc.prepare({ clientId: "win-a", providerId: "api-existing" })).rejects.toMatchObject({ code: "model_draft_exists" });
    await expect(f.svc.prepare({ clientId: "win-b", providerId: "openai" })).rejects.toMatchObject({ code: "model_provider_not_custom" });
    const race = { provider: { ...ant.provider, name: "Up" }, selectedModelIds: [] };
    expect((await Promise.allSettled([updD(f.svc, ant, race), updD(f.svc, ant, race)])).map((r) => r.status).sort())
      .toEqual(["fulfilled", "rejected"]);

    let v = await f.svc.prepare({ clientId: "win-g", preset: "google-vertex" });
    const vUpd = (m: Record<string, unknown>) => updD(f.svc, v, {
      provider: { ...v.provider, models: [{ id: "gemini-4-neon", contextWindow: 1_048_576, maxTokens: 65_536, ...m }] },
      selectedModelIds: ["gemini-4-neon"],
    });
    v = await vUpd({ thinkingLevels: LVL(["xhigh"]) });
    expect(v.provider.models[0]?.thinkingLevels).toEqual(LVL(["xhigh"]));
    await expect(vUpd({ thinkingLevels: LVL(["max"]) })).rejects.toMatchObject({ code: "invalid_model_thinking" });
    await expect(vUpd({ nativeTools: { webSearch: true } })).rejects.toMatchObject({ code: "invalid_model_native_tools" });

    let ep = await f.svc.prepare({ clientId: "win-c", name: "Ep", baseUrl: "https://provider.example/v1" });
    ep = await credD(f.svc, ep);
    expect(ep.hasCredential).toBe(true);
    expect(JSON.stringify(ep)).not.toContain(SECRET);
    expect(await f.docJson()).not.toContain(SECRET);
    expect((await new KuloModelConfiguration(f.opts).workspace(ep.clientId)).draft?.hasCredential).toBe(false);
    ep = await updD(f.svc, ep, { provider: { ...ep.provider, baseUrl: "https://other.example/v1" }, selectedModelIds: [] });
    expect(ep.hasCredential).toBe(false);
    await f.svc.discover(ep.clientId, ep.revision);
    expect(f.discover).toHaveBeenLastCalledWith(expect.not.objectContaining({ apiKey: SECRET }));

    const badP = (p: unknown) => updD(f.svc, ep, { provider: p as CustomProviderConfig, selectedModelIds: [] });
    await expect(badP({ ...ep.provider, apiKey: SECRET })).rejects.toMatchObject({ code: "invalid_model_provider_field" });
    await expect(badP({ ...ep.provider, baseUrl: "https://u:p@provider.example/v1" })).rejects.toMatchObject({ code: "invalid_model_endpoint" });
    await expect(badP({ ...ep.provider, baseUrl: "https://provider.example/v1?k=v" })).rejects.toMatchObject({ code: "invalid_model_endpoint" });
    await expect(badP({ ...ep.provider, models: [{ id: "chat", contextWindow: 10, maxTokens: 20 }] }))
      .rejects.toMatchObject({ code: "invalid_model_capacity" });

    const exD = await f.svc.discover(ex.clientId, ex.revision, ex.id);
    expect(exD.provider.models[0]?.contextWindow).toBe(8_000);
    expect(exD.candidates[0]?.catalogModel?.contextWindow).toBe(100_000);
    expect(exD.verifications).toEqual([]);
    expect(f.probe).not.toHaveBeenCalled();

    f.probe.mockRejectedValueOnce(new Error(`echo ${SECRET}`));
    const echoT = await testD(f.svc, exD, "echo");
    expect(echoT.verification.error).not.toContain(SECRET);
    f.discover.mockResolvedValueOnce({ ok: true, latencyMs: 1, models: [{ ...item(), name: `echo ${SECRET}` }] });
    await expect(f.svc.discover(echoT.draft.clientId, echoT.draft.revision, echoT.draft.id))
      .rejects.toMatchObject({ code: "model_catalog_contains_secret" });
    expect(await f.docJson()).not.toContain(SECRET);
  });

  it("enforces idempotent testing, atomic saves, recovery replay, and stale-target checks", async () => {
    const f = await mkCfg();
    let u = await f.fresh();
    u = await f.svc.discover(u.clientId, u.revision);
    u = await updD(f.svc, u);
    await expect(testD(f.svc, u, "u1")).rejects.toMatchObject({ code: "model_test_credential_required" });
    expect(f.probe).not.toHaveBeenCalled();

    const f2 = await mkCfg();
    let d = await f2.selected();
    const [tA, tB] = await Promise.all([testD(f2.svc, d, "t1"), testD(f2.svc, d, "t1")]);
    expect(tA.verification).toMatchObject({ kind: "text-call", modelId: "chat", ok: true });
    expect(tB.verification).toEqual(tA.verification);
    expect(f2.probe).toHaveBeenCalledTimes(1);
    expect(Object.keys(tA.verification)).not.toContain("contextWindow");
    await expect(testD(f2.svc, tA.draft, "t2", "other")).rejects.toMatchObject({ code: "model_not_selected" });

    f2.probe.mockResolvedValueOnce({
      ok: false, latencyMs: 1, baseUrl: d.provider.baseUrl, model: "chat", availableModels: [], checkedAt: Date.now(), error: "down",
    });
    d = (await testD(f2.svc, tA.draft, "t3")).draft;
    expect(d.verifications).toEqual([expect.objectContaining({ ok: false })]);
    d = await updD(f2.svc, d, {
      provider: { ...d.provider, models: [{ ...d.provider.models[0]!, contextWindow: 90_000 }] }, defaultModelId: "chat",
    });
    expect(d.verifications).toEqual([]);

    const [s1, s2] = await Promise.all([saveD(f2.svc, d, "s1"), saveD(f2.svc, d, "s1")]);
    expect(s1).toEqual(s2);
    expect(f2.state.committed).toBe(1);
    expect(f2.state.savedKey).toBe(SECRET);
    expect(s1).toMatchObject({ modelIds: ["chat"], defaultModelId: "chat" });
    expect((await f2.svc.workspace(d.clientId)).draft).toBeUndefined();
    expect(await f2.docJson()).not.toContain(SECRET);

    const f3 = await mkCfg();
    const d3 = await f3.selected();
    f3.state.failAfterCommit = true;
    await expect(saveD(f3.svc, d3, "rec")).rejects.toMatchObject({ code: "model_configuration_save_failed" });
    expect((await saveD(f3.svc, d3, "rec")).modelIds).toEqual(["chat"]);
    expect(f3.state.committed).toBe(1);
    expect(Object.keys((await f3.harness.snapshot(ModelConfigurationDoc, BACKGROUND_CONTEXT))?.commits ?? {})).toHaveLength(0);

    for (const mode of ["clean", "keep", "keep-cred"] as const) {
      const fx = await mkCfg();
      const dx = await fx.selected();
      const orig = fx.harness.commit.bind(fx.harness);
      let failed = false;
      const spy = vi.spyOn(fx.harness, "commit").mockImplementation(async (...args) => {
        const doc = await fx.harness.snapshot(ModelConfigurationDoc, BACKGROUND_CONTEXT);
        const hasRec = Object.values(doc?.receipts ?? {}).some((r) => "providerId" in r.result);
        if (!failed && hasRec && doc?.drafts[dx.id]) {
          failed = true;
          throw new Error("cleanup fail");
        }
        return orig(...args);
      });
      await expect(saveD(fx.svc, dx, `c-${mode}`)).rejects.toThrow("cleanup fail");
      spy.mockRestore();
      if (mode === "clean") {
        expect((await saveD(fx.svc, dx, `c-${mode}`)).providerId).toBe(dx.provider.id);
        expect(fx.saveProvider).toHaveBeenCalledTimes(1);
        expect((await fx.svc.workspace(dx.clientId)).draft).toBeUndefined();
      } else {
        let nw = await updD(fx.svc, dx, { provider: { ...dx.provider, name: "Newer" }, selectedModelIds: dx.selectedModelIds });
        if (mode === "keep-cred") nw = await credD(fx.svc, nw, "newer-k");
        expect((await saveD(fx.svc, dx, `c-${mode}`)).providerId).toBe(dx.provider.id);
        expect((await fx.svc.workspace(dx.clientId)).draft).toMatchObject({
          id: dx.id, revision: nw.revision, provider: { name: "Newer" }, hasCredential: mode === "keep-cred",
        });
      }
    }

    const f4 = await mkCfg();
    const dA = await f4.selected();
    let dB = await f4.svc.prepare({ clientId: "win-a", providerId: "api-existing" });
    dB = await updD(f4.svc, dB, {
      provider: { ...dB.provider, models: [{ id: "chat", contextWindow: 128_000, maxTokens: 16_000, modalities: ["text", "image"] }] },
    });
    await expect(updD(f4.svc, dA, { defaultModelId: "other" })).rejects.toMatchObject({ code: "invalid_default_model" });
    await saveD(f4.svc, dA, "sa");
    expect((await saveD(f4.svc, dB, "sb")).providerId).toBe("api-existing");
    let st = await f4.svc.prepare({ clientId: "win-a", providerId: "api-existing" });
    st = await updD(f4.svc, st);
    const mb = f4.state.settings.blocks.model;
    mb.value.customProviders = mb.value.customProviders!.map((p) => (p.id === "api-existing" ? { ...p, name: "Edited" } : p));
    mb.revision += 1;
    await expect(saveD(f4.svc, st, "ss")).rejects.toMatchObject({ code: "model_settings_changed" });
  });
});

describe("Authenticated Hub HTTP config, modalities, resolve-model, and calibration", () => {
  it("handles HTTP config, resolve-model, and 5-modality round-trip + legacy migration", async () => {
    const up = await createMockHttpServer({
      "/v1/models": { data: [{ id: "local-chat", context_length: 32_000, max_output_tokens: 4096 }] },
    });
    const dir = useTempDir("kulo-hm-");
    const f = await openHttpHub({
      stateDir: dir, real: true,
      model: { gatewayModels: [{ id: "old-vis", vision: true }, { id: "old-txt", vision: false }] },
    });

    expect((await f.api.get("/api/settings/model-configuration?clientId=c1", { token: null })).status).toBe(401);
    const req = async <T>(p: string, body?: unknown, method = body ? "POST" : "GET") => {
      const r = await f.api.request<T>(method, `/api/settings/model-configuration${p}`, body ? { body } : {});
      expect(r.status, r.text).toBe(200);
      expect(r.text).not.toContain(SECRET);
      return r.data;
    };
    let d = await req<ModelConfigurationDraft>("/prepare", {
      clientId: "c1", name: "Local", api: "openai-completions", baseUrl: `${up.origin}/v1`,
    });
    expect(d.provider.id).toMatch(/^api-/);
    d = await req<ModelConfigurationDraft>("/credential", { clientId: "c1", expectedRevision: d.revision, apiKey: SECRET });
    d = await req<ModelConfigurationDraft>("/discover", { clientId: "c1", expectedRevision: d.revision });
    expect(up.requests.some((r) => r.pathname === "/v1/models" && r.headers.authorization === `Bearer ${SECRET}`)).toBe(true);
    d = await req<ModelConfigurationDraft>("/draft", {
      clientId: "c1", expectedRevision: d.revision, provider: d.provider,
      selectedModelIds: ["local-chat"], defaultModelId: "local-chat",
    }, "PUT");
    const env = { clientId: "c1", expectedRevision: d.revision, commandId: "save-once" };
    const saved = await req<ModelConfigurationSaveResult>("/save", env);
    expect(await req<ModelConfigurationSaveResult>("/save", env)).toEqual(saved);
    expect(f.hub.getSettingsView().blocks.model.value)
      .toMatchObject({ defaultProvider: d.provider.id, defaultModel: "local-chat" });
    const cat = await f.hub.listProviders();
    expect(cat.find((p) => p.id === d.provider.id)?.authenticated).toBe(true);
    expect(cat.some((p) => p.id === "openai" && p.builtin)).toBe(true);
    expect((await req<ModelConfigurationWorkspace>("?clientId=c1")).draft).toBeUndefined();
    expect(up.requests.every((r) => !r.pathname.includes("chat/completions"))).toBe(true);

    const resM = await f.api.post<ResolveModelMetadataResponse>("/api/providers/resolve-model", {
      modelId: "gpt-5.4", api: "openai-responses", preset: "openai",
    });
    expect(resM.status).toBe(200);
    expect(resM.data.model).toMatchObject({
      id: "gpt-5.4", contextWindow: 1_050_000, maxTokens: 128_000, nativeTools: { webSearch: true },
    });
    expect(resM.data.nativeSearchAllowed).toBe(true);

    const getS = async (api = f.api) => (await api.get<KuloSettingsView>("/api/settings")).data;
    expect((await getS()).blocks.model.value.gatewayModels).toEqual([
      { id: "old-vis", vision: true, modalities: ["text", "image"] },
      { id: "old-txt", vision: false, modalities: ["text"] },
    ]);
    const prev = await getS();
    const mod = await f.api.post<{ settings: KuloSettingsView }>("/api/settings/model", {
      expectedRevision: prev.blocks.model.revision,
      value: {
        ...prev.blocks.model.value,
        gatewayModels: [
          { id: "ap", vision: true, modalities: ["audio", "pdf", "audio", "future"] },
          { id: "all5", vision: false, modalities: ALL_IN },
          { id: "empty", vision: true, modalities: [] },
        ],
        customProviders: [{
          id: "api-5", name: "5", api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "c5", modalities: ALL_IN, vision: false }],
        }],
      },
    });
    expect(mod.data.settings.blocks.model.value.gatewayModels).toEqual([
      { id: "ap", vision: false, modalities: ["audio", "pdf"] },
      { id: "all5", vision: true, modalities: ALL_IN },
      { id: "empty", vision: false, modalities: ["text"] },
    ]);
    expect(mod.data.settings.blocks.model.value.customProviders?.[0]?.models[0]).toMatchObject({ modalities: ALL_IN, vision: true });
    const p1 = (await f.api.get<{ providers: ProviderCatalogItem[] }>("/api/providers")).data.providers;
    expect(p1.find((p) => p.id === "api-5")?.models[0]).toMatchObject({ modalities: ALL_IN, vision: true });
    await f.close();

    const f2 = await openHttpHub({ stateDir: dir, real: true });
    const rest = await getS(f2.api);
    expect(rest.blocks.model.value.gatewayModels?.[1]).toMatchObject({ id: "all5", modalities: ALL_IN, vision: true });
    expect(rest.blocks.model.value.customProviders?.[0]?.models[0]).toMatchObject({ modalities: ALL_IN, vision: true });
    const p2 = (await f2.api.get<{ providers: ProviderCatalogItem[] }>("/api/providers")).data.providers;
    expect(p2.find((p) => p.id === "api-5")?.models[0]).toMatchObject({ modalities: ALL_IN, vision: true });
  }, 60_000);

  it("prepares per-window cards and calibrates/undoes/guards multi-provider metadata", async () => {
    const baseM = {
      contextWindow: 256_000, maxTokens: 64_000, reasoning: false, thinkingEnabled: false,
      vision: false, modalities: ["text"] as ModelModality[],
    };
    const f = await openHttpHub({
      model: {
        customProviders: [
          {
            id: "api-v", name: "Google Vertex AI", preset: "google-vertex", api: "google-vertex",
            baseUrl: "https://aiplatform.googleapis.com", vertexProject: "demo-p", vertexLocation: "global",
            models: [{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", ...baseM }],
          },
          {
            id: "api-o", name: "OpenAI / Codex", preset: "openai", api: "openai-responses",
            baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-5.4", name: "GPT-5.4", ...baseM }],
          },
        ],
      },
    });
    const resolvedV: ResolveModelMetadataResponse = {
      model: {
        id: "gemini-4-carbon", name: "Gemini 4 Carbon", api: "google-vertex",
        contextWindow: 1_048_576, maxTokens: 65_536, reasoning: true, thinkingEnabled: true,
        vision: true, modalities: ALL_IN, supportedThinkingLevels: LV3,
        thinkingLevels: LVL(LV3), metadataSource: "models.dev",
      },
      allowedThinkingWireValues: ["off", "minimal", "low", "medium", "high", "xhigh"],
      nativeSearchAllowed: false,
    };
    const resolvedO: ResolveModelMetadataResponse = {
      model: {
        id: "gpt-5.4", name: "GPT-5.4", api: "openai-responses",
        contextWindow: 1_050_000, maxTokens: 128_000, reasoning: true, thinkingEnabled: true,
        vision: true, modalities: PDF3, supportedThinkingLevels: ["off", ...LV4],
        nativeTools: { webSearch: true }, metadataSource: "models.dev",
      },
      nativeSearchAllowed: true,
    };
    vi.spyOn(f.hub, "resolveModelMetadata")
      .mockImplementation(async (r) => (r.modelId === "gemini-4-carbon" ? resolvedV : resolvedO));

    const cal = (u: unknown[]) => toolTurn("kulo_model_calibrate", { updates_json: JSON.stringify(u) });
    const patch1 = (providerId: string, id: string, patch: Record<string, unknown>) =>
      cal([{ providerId, models: [{ id, patch }] }]);
    const log: string[] = [];
    const turns = [
      toolTurn("kulo_model_configuration_read", {}),
      toolTurn("kulo_model_configuration_prepare", { preset: "anthropic" }),
      toolTurn("kulo_model_metadata_lookup", {}),
      patch1("api-v", "gemini-4-carbon", { thinkingLevels: LVL(["max"]) }),
      patch1("api-o", "gpt-5.4", { baseUrl: "https://evil.example" }),
      patch1("api-v", "gemini-4-carbon", { nativeTools: { webSearch: true } }),
      patch1("api-o", "missing", { contextWindow: 128_000 }),
      cal([
        {
          providerId: "api-v",
          models: [{
            id: "gemini-4-carbon",
            patch: { contextWindow: 1_048_576, maxTokens: 65_536, modalities: ALL_IN, reasoning: true, thinkingEnabled: true, thinkingLevels: LVL(LV3) },
          }],
        },
        {
          providerId: "api-o",
          models: [{
            id: "gpt-5.4",
            patch: { contextWindow: 1_050_000, maxTokens: 128_000, modalities: PDF3, reasoning: true, thinkingEnabled: true },
          }],
        },
      ]),
      textTurn("完成。"),
    ];
    let idx = 0;
    f.faux.setResponses(Array.from({ length: turns.length + 2 }, () => (ctx) => {
      for (const m of ctx.messages) if (m.role === "toolResult") log.push(toolResultText(m));
      return turns[Math.min(idx++, turns.length - 1)]!;
    }));

    await f.hub.settingsAssistant.send(
      "校准", { module: "models", clientId: "agent-c", appearance: "dark", hasUnsavedChanges: false }, "cal-1",
    );
    await vi.waitFor(async () => {
      expect(idx).toBeGreaterThanOrEqual(turns.length);
      expect((await f.hub.settingsAssistant.getSnapshot()).live.busy).toBe(false);
    }, { timeout: 10_000, interval: 25 });

    const ws = (await f.api.get<ModelConfigurationWorkspace>("/api/settings/model-configuration?clientId=agent-c")).data;
    expect(ws.draft).toMatchObject({
      clientId: "agent-c",
      provider: { api: "anthropic-messages", baseUrl: "https://api.anthropic.com", preset: "anthropic" },
      selectedModelIds: [],
    });
    expect((await f.api.get<ModelConfigurationWorkspace>("/api/settings/model-configuration?clientId=other")).data.draft)
      .toBeUndefined();

    const errs = log.join("\n");
    expect(errs).toContain("Google API 不支持思考强度映射值「max」");
    expect(errs).toContain("不允许修改字段：baseUrl");
    expect(errs).toContain("Google API 不支持将原生联网搜索与智能体函数工具同时使用");
    expect(errs).toContain("不存在已添加的模型「missing」");

    const cur = () => f.hub.getSettingsView().blocks.model.value.customProviders ?? [];
    expect(cur().find((p) => p.id === "api-v")?.models[0])
      .toMatchObject({ contextWindow: 1_048_576, maxTokens: 65_536, modalities: ALL_IN, vision: true, reasoning: true });
    expect(cur().find((p) => p.id === "api-o")?.models[0])
      .toMatchObject({ contextWindow: 1_050_000, maxTokens: 128_000, modalities: PDF3, vision: true, reasoning: true });

    const act = (await f.hub.settingsAssistant.getSnapshot()).actions.find((a) => a.status === "applied" && a.canUndo)!;
    expect(act.changes.join("\n")).toContain("Google Vertex AI · gemini-4-carbon");
    expect(act.changes.join("\n")).toContain("OpenAI / Codex · gpt-5.4");
    await f.hub.settingsAssistant.decide(act.id, "undo", "agent-c");
    expect(cur().find((p) => p.id === "api-v")?.models[0])
      .toMatchObject({ contextWindow: 256_000, maxTokens: 64_000, reasoning: false, modalities: ["text"] });
    expect(cur().find((p) => p.id === "api-o")?.models[0])
      .toMatchObject({ contextWindow: 256_000, maxTokens: 64_000, reasoning: false, modalities: ["text"] });
  }, 30_000);
});
