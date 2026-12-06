import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import {
  cleanGoogleImageModelId, describeKuloError, getImageModelPreset, getImageModelProfile,
  isConversationModel, isImageGenerationModel, isOfficialVertexBaseUrl,
  isVerifiedImageBinaryPayload as isImgBin, isVerifiedImageContainerValue as isImgBox,
  isVerifiedImageDataUrl as isImgUrl, MAX_VERIFIED_IMAGE_BYTES,
  normalizeImageGenerationParameters as normP, resolveVertexImageBaseUrl,
  validateCustomImageAdapter, VISION_IMAGE_MIMES,
  type CapabilitiesWorkspaceSnapshot, type CustomImageAdapter, type CustomModelConfig,
  type DiscoverModelsRequest, type DiscoverModelsResponse, type ImageCapabilityConfiguration,
  type ImageCapabilityDraft, type ImageDraftSaveResult, type MediaConnectionView,
  type MediaJob, type ProviderCatalogItem, type ProviderModelItem,
} from "@kulo/protocol";
import { KuloCapabilities, KuloCapabilitiesDoc } from "../packages/hub/src/capabilities.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { ImageConfigurationDoc, KuloImageConfiguration } from "../packages/hub/src/image-configuration.js";
import { discoverImageProviderAdapters } from "../packages/hub/src/image-provider-adapters.js";
import { customImageRequest, generateImage } from "../packages/hub/src/media-adapters.js";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { FileCredentialStore, KuloProviderManager } from "../packages/hub/src/providers.js";
import { applySettingsBlockUpdate, type KuloDurableSettings } from "../packages/hub/src/settings.js";
import { describeLocalizedKuloError } from "../packages/web/src/kulo-error.js";
import { setLanguage } from "../packages/web/src/kulo-i18n.js";
import { makeApiKeyCred, makeOAuthCred } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import {
  registerCleanup, stubEnv, TINY_PNG as PNG, TINY_PNG_B64 as PNG64, useTempDir, waitFor,
} from "./helpers/temp-env.js";

const CTX = BACKGROUND_CONTEXT;
const KEY = "synthetic-img-key";
const NTOK = "img-node-tok";
const OAI = "https://api.openai.com/v1";
const GEM = "https://generativelanguage.googleapis.com/v1beta";
const VB = "https://aiplatform.googleapis.com";
const VP = `${VB}/v1/projects/demo-proj/locations/global`;
const OR = "https://openrouter.ai/api/v1";
const IMG_M = "https://img-m.example/v1";
const FLARE = "gpt-image-2.6-flare";
const BAN = "gemini-nano-banana-2.1";
const FLS = "gemini-3.1-flash-image-preview";
const OAI_A = "openai-image";
const GEM_A = "gemini-image";
const VTX_A = "vertex-image";
const CUS_A = "custom-image";
const IPNG = "image/png";
const VC = "vision-chat";
const AM = "api-media";
const VCR = "vendor-custom-render";
const OUT_M: CustomModelConfig = { id: VCR, purpose: "image", outputModalities: ["image"] };
const SCTX = {
  module: "capabilities" as const, appearance: "light" as const,
  hasUnsavedChanges: false, clientId: "img-http",
};

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const rej = (p: Promise<unknown>, want: Record<string, unknown>) => expect(p).rejects.toMatchObject(want);
const mkCfg = (ex: Partial<ImageCapabilityConfiguration> = {}): ImageCapabilityConfiguration =>
  ({ adapter: OAI_A, name: "Img", modelId: FLARE, baseUrl: "https://images.example/v1", ...ex });
const mkM = (id: string, ex: Partial<ProviderModelItem> = {}): ProviderModelItem => ({
  id, name: id, modalities: ["text", "image"], vision: true, reasoning: false,
  supportedThinkingLevels: ["off"], contextWindow: 100_000, maxTokens: 10_000, ...ex,
});
const mkP = (id: string, ex: Partial<ProviderCatalogItem> = {}): ProviderCatalogItem => ({
  id, name: id, builtin: false, api: "openai-completions", baseUrl: OAI,
  authenticated: true, authType: "api_key", supportsApiKey: true, supportsOAuth: false, models: [], ...ex,
});
const jRes = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const mkJob = (ex: Partial<MediaJob>): MediaJob => ({
  id: "mj", operationId: "o", capabilityId: "c", capabilityRevision: 1, connectionId: "rc",
  adapter: CUS_A, modelId: FLARE, kind: "image", prompt: "p", inputAssetIds: [],
  format: "png", count: 1, source: { conversationId: 1, topicId: "root" }, status: "running",
  assets: [], createdAt: 1, updatedAt: 1, ...ex,
});

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_HINDSIGHT_API_KEY: "", HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "",
    NO_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "", no_proxy: "",
  });
});
afterEach(() => {
  setLanguage("zh");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openSetup() {
  const dir = useTempDir("kulo-img-setup-");
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "s", models: [{ id: "c" }] }).provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, CTX);
  await harness.root(CTX, { agent: { model: { provider: "s", modelId: "c" } } });
  registerCleanup(() => harness.close(CTX));
  const state = { providers: [mkP("api-img")] };
  const caps = new KuloCapabilities({
    harness, credentials: new FileCredentialStore(path.join(dir, "c.json")),
    envs: () => [], browser: async () => { throw new Error("unused"); },
    resolveProviderApiKey: async (id, url) => state.providers.some((p) =>
      p.id === id && p.baseUrl && new URL(p.baseUrl).origin === new URL(url).origin
      && p.authenticated && p.authType === "api_key",
    ) ? KEY : undefined,
  });
  const discover = vi.fn(async (_r: DiscoverModelsRequest): Promise<DiscoverModelsResponse> => ({
    ok: true, latencyMs: 0, models: [mkM(FLARE), mkM(VC)],
  }));
  const setup = new KuloImageConfiguration({
    harness, capabilities: caps, providers: async () => state.providers, discover, onChanged: vi.fn(),
  });
  const setP = (provs: ProviderCatalogItem[], ms?: ProviderModelItem[]) => {
    state.providers = provs;
    if (ms) discover.mockResolvedValue({ ok: true, latencyMs: 0, models: ms });
  };
  return {
    harness, setup, caps, state, discover, setP,
    upd: (config: ImageCapabilityConfiguration, expectedRevision?: number) =>
      setup.updateDraft({ clientId: "a", expectedRevision, config }),
    save: (expectedRevision: number, commandId = "s1", clientId = "a") =>
      setup.saveDraft({ clientId, expectedRevision, commandId }),
    imp: (discoveryId: string, candidateIds: string[], commandId: string, ex = {}) =>
      setup.importModels({ clientId: "a", discoveryId, candidateIds, commandId, ...ex }),
    disc: (ids?: string[], c = "a") => setup.discover(c, ids),
  };
}

describe("image configuration workspace & HTTP management", () => {
  it("manages drafts, CAS, secret/proto guards, idempotent saves, and discovery/import", async () => {
    const f = await openSetup();
    const d1 = await f.upd(mkCfg({ name: "", modelId: "", baseUrl: "" }), 0);
    eq([d1.revision, (await f.setup.workspace("b")).draft], [1, undefined]);
    await rej(f.save(1, "inc"), { status: 400 });
    const d2 = await f.upd(mkCfg({ name: "Filled" }), 1);
    await rej(f.upd(mkCfg({ name: "Stale" }), 1), { status: 409, code: "image_draft_conflict" });
    await rej(f.setup.discardDraft("a", 1), { status: 409 });
    await f.setup.discardDraft("a", d2.revision);
    const d3 = await f.upd(mkCfg({ name: "New" }));
    expect(d3.revision).toBeGreaterThan(d2.revision);
    await rej(f.upd(mkCfg(), d2.revision), { status: 409 });
    await f.setup.discardDraft("a", d3.revision);
    for (const ex of [
      { apiKey: KEY }, { baseUrl: `https://u:${KEY}@images.example/v1` },
      { baseUrl: `https://images.example/v1?api_key=${KEY}` },
      { defaults: { custom: { access_token: KEY } } },
      { customAdapter: { generate: { headers: { Authorization: KEY } } } },
      JSON.parse('{"defaults":{"custom":{"__proto__":{"polluted":true}}}}'),
      { routing: { constructor: { polluted: true } } }, { imageProfile: { formats: "png" } },
      { imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0, parameters: {} } },
      { defaults: [] },
    ]) await rej(f.upd({ ...mkCfg(), ...ex } as ImageCapabilityConfiguration), { status: 400 });
    expect(JSON.stringify(await f.harness.snapshot(ImageConfigurationDoc, CTX)) ?? "").not.toContain(KEY);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const d4 = await f.upd(mkCfg());
    const [s1, s2] = await Promise.all([f.save(d4.revision), f.save(d4.revision)]);
    eq([s2, (await f.caps.listInputs("a")).length, (await f.caps.listInputs("b")).length], [s1, 1, 0]);
    mo(s1.input, { clientId: "a", capabilityId: s1.capability.id, kind: "secret" });
    await rej(f.save(d4.revision + 1), { code: "image_setup_command_conflict" });
    await rej(f.save(d4.revision, "s1", "b"), { code: "image_draft_conflict" });
    f.setP([
      mkP("api-img", { models: [mkM("gpt-image-2.5-sunburst"), mkM(VC)] }),
      mkP("sub", { authType: "oauth", supportsOAuth: true }), mkP("off", { authenticated: false }),
      mkP("google", { api: "google-generative-ai", baseUrl: GEM }),
    ]);
    f.discover.mockImplementation(async (r) => ({
      ok: true, latencyMs: 0,
      models: r.providerId === "google"
        ? [mkM(`models/${BAN}`), mkM("models/gemini-chat")]
        : [mkM("fresh-render", { purpose: "image", outputModalities: ["image"] }), mkM(`${FLARE}?bad`), mkM(VC)],
    }));
    const found = await f.disc();
    eq([
      f.discover.mock.calls.map(([r]) => r.providerId),
      found.candidates.map((c) => c.modelId),
      found.candidates.every((c) => c.id !== c.modelId),
      (await f.setup.workspace("b")).discovery,
      (await f.setup.workspace()).providers.find((p) => p.id === "sub")?.imageSupported,
    ], [["api-img", "google"], ["fresh-render", "gpt-image-2.5-sunburst", BAN], true, undefined, false]);
    await rej(f.disc(["sub"]), { code: "image_provider_unavailable" });
    f.setP([mkP("api-img", { models: [mkM("gpt-image-2.5-flare")] })]);
    f.discover.mockResolvedValueOnce({ ok: false, latencyMs: 0, models: [] });
    mo(await f.disc(), { status: "partial", candidates: [expect.objectContaining({ modelId: "gpt-image-2.5-flare" })] });
    f.setP([mkP("gw", { baseUrl: "https://gateway.example/v1" })], [mkM(FLARE)]);
    const gwf = await f.disc();
    mo(gwf.candidates[0], { needsConfiguration: true, adapter: CUS_A });
    eq((await f.imp(gwf.id, [gwf.candidates[0]!.id], "gw")).added, []);
    f.setP([mkP("openai", { builtin: true, api: undefined, models: [mkM(VC, { api: "openai-responses" })] })]);
    const bf = await f.disc();
    expect(f.discover).toHaveBeenCalledWith({ providerId: "openai", api: "openai-responses" });
    const cId = bf.candidates[0]!.id;
    for (const [ids, ex, code] of [
      [[cId], { allowTaskGeneration: "true" }, "invalid_image_generation_permission"],
      [[bf.candidates[0]!.modelId], {}, "image_candidate_unavailable"],
      [[cId], { clientId: "b" }, "image_discovery_changed"],
    ] as const) await rej(f.imp(bf.id, [...ids], "i1", ex), { code });
    const b2 = await f.disc();
    await rej(f.imp(bf.id, [cId], "i1"), { code: "image_discovery_changed" });
    const c2 = b2.candidates[0]!.id;
    f.state.providers[0]!.baseUrl = "https://changed.example/v1";
    eq((await f.imp(b2.id, [c2], "i2")).added, []);
    f.state.providers[0]!.baseUrl = b2.candidates[0]!.baseUrl;
    const bWin = await f.disc(undefined, "b");
    const [w1, w2] = await Promise.all([
      f.imp(b2.id, [c2], "i2", { allowTaskGeneration: true }),
      f.imp(bWin.id, [bWin.candidates[0]!.id], "i2", { clientId: "b", allowTaskGeneration: false }),
    ]);
    eq([w1.added[0]!.allowTaskGeneration, w2.added[0]!.id], [true, w1.added[0]!.id]);
    f.setP([
      mkP("v1", { api: "google-vertex", baseUrl: VB, vertexProject: "demo-proj", vertexLocation: "global" }),
      mkP("vb", { api: "google-vertex", baseUrl: VB, vertexProject: "demo-proj" }),
    ], [mkM(BAN), mkM(FLS), mkM("gemini-3.8-flash")]);
    const ws = await f.setup.workspace("a");
    mo(ws.providers.find((p) => p.id === "v1"), { imageSupported: true, baseUrl: VP });
    expect(ws.providers.find((p) => p.id === "vb")?.imageSupported).toBe(false);
    const vf = await f.disc(["v1"]);
    eq(vf.candidates.map((c) => [c.modelId, c.adapter]), [[BAN, VTX_A], [FLS, VTX_A]]);
    expect((await f.imp(vf.id, [vf.candidates[0]!.id], "vi", { allowTaskGeneration: true })).added).toHaveLength(1);
    expect((await f.setup.workspace("a")).discovery!.candidates[0]!.alreadyAdded).toBe(true);
  });

  it("enforces HTTP auth, validation, Settings Assistant draft, web_fetch SSRF, and /test", async () => {
    const up = await createMockHttpServer({
      "POST /v1/images/generations": () => ({ data: [{ b64_json: PNG64 }] }),
      "*": () => ({ id: FLARE }),
    });
    const baseUrl = `${up.origin}/v1`;
    const transcripts: unknown[] = [];
    let [ph, reply] = [0, () => textTurn("已更新")];
    const f = await createHubFixture({
      prefix: "kulo-img-http-", modelId: "img-chat", withTitleRouter: true, enableLocalEnv: false, http: true,
      config: { envTokens: { "img-node": NTOK }, workerEnvIds: ["img-node"] },
      respond: (ctx) => (transcripts.push(ctx), reply()),
    });
    const [api, cid, P] = [f.api!, SCTX.clientId, "/api/capabilities/image"];
    const pSt = async (p: string, b: unknown) => (await api.post(`${P}${p}`, b)).status;
    const dc = (u = "https://img-fix.example/v1") => ({ name: "HTTP img", adapter: OAI_A, modelId: FLARE, baseUrl: u });
    const runSet = async (msg: string, reqId: string, steps: Array<() => ReturnType<typeof textTurn>>) => {
      ph = 0;
      reply = () => (steps[ph++] ?? (() => textTurn("ok")))();
      await f.hub.settingsAssistant.send(msg, SCTX, reqId);
      await waitFor(async () => ph >= steps.length && !(await f.hub.settingsAssistant.getSnapshot()).live.busy);
    };
    const waitJob = (id: string, deliv = false) => waitFor(async () =>
      (await f.hub.mediaJobs.list()).some((j) => j.id === id && j.status === "completed" && (!deliv || !!j.deliveredAt)),
    );
    const routes: Array<[string, string, unknown]> = [
      ["GET", "/api/capabilities", undefined], ["POST", `${P}/draft`, { clientId: cid, config: dc() }],
      ["DELETE", `${P}/draft`, { clientId: cid }],
      ["POST", `${P}/draft/save`, { clientId: cid, expectedRevision: 1, commandId: "s" }],
      ["GET", `${P}/discover?clientId=${cid}`, undefined], ["POST", `${P}/discover`, { clientId: cid }],
      ["POST", `${P}/import`, { clientId: cid }],
      ["PUT", `${P}/routing`, { settings: {}, expectedRevision: 0, commandId: "r" }],
      ["POST", `${P}/cap-x/test`, { clientId: cid, commandId: "t" }],
    ];
    for (const token of [null, NTOK]) {
      for (const [m, p, body] of routes) {
        expect((await api.request(m, p, { body, token })).status, `${m} ${p}`).toBe(401);
      }
    }
    for (const bad of [
      { config: dc() }, { clientId: "constructor", config: dc() },
      { clientId: cid, config: dc(), extra: 1 }, { clientId: cid, config: { ...dc(), apiKey: KEY } },
      { clientId: cid, config: { ...dc(), defaults: { custom: JSON.parse('{"__proto__":{"p":1}}') } } },
      { clientId: cid, config: dc(), expectedRevision: -1 },
    ]) expect(await pSt("/draft", bad)).toBe(400);
    const d = await api.post<ImageCapabilityDraft>(`${P}/draft`, {
      clientId: cid, expectedRevision: 0, config: dc(baseUrl),
    });
    eq([
      d.status, d.headers.get("cache-control"),
      await pSt("/draft", { clientId: cid, expectedRevision: 0, config: dc() }),
    ], [200, "no-store", 409]);
    for (const rev of [undefined, "1", -1]) {
      expect(await pSt("/draft/save", { clientId: cid, expectedRevision: rev, commandId: "x" })).toBe(400);
    }
    expect(await pSt("/import", { clientId: cid, discoveryId: "d", commandId: "i", candidateIds: ["c", "c"] })).toBe(400);
    await runSet("改名", "upd-d", [
      () => toolTurn("kulo_capabilities_read", {}),
      () => toolTurn("kulo_image_draft", {
        action: "update", config: JSON.stringify({ ...d.data.config, name: "Updated by Kulo" }),
      }),
      () => textTurn("已更新"),
    ]);
    const ws1 = (await api.get<CapabilitiesWorkspaceSnapshot>(`/api/capabilities?clientId=${cid}`)).data;
    mo(ws1.imageSetup!.draft, { revision: d.data.revision + 1, config: { name: "Updated by Kulo" } });
    for (const tn of [
      "kulo_image_draft", "kulo_image_models_discover",
      "kulo_image_models_import", "kulo_image_routing", "web_fetch",
    ]) expect(JSON.stringify(transcripts)).toContain(tn);
    const sr = { clientId: cid, expectedRevision: ws1.imageSetup!.draft!.revision, commandId: "save-1" };
    const saved = await api.post<ImageDraftSaveResult>(`${P}/draft/save`, sr);
    mo(saved.data.capability, { name: "Updated by Kulo", allowTaskGeneration: true });
    eq([
      (await api.post<ImageDraftSaveResult>(`${P}/draft/save`, sr)).data,
      (await api.get<CapabilitiesWorkspaceSnapshot>("/api/capabilities?clientId=other")).data.inputs,
      up.requests,
    ], [saved.data, [], []]);
    await runSet("读说明", "priv-doc", [
      () => toolTurn("web_fetch", { url: "http://127.0.0.1:9/priv" }), () => textTurn("ok"),
    ]);
    const tr = (transcripts as Array<{ messages: Array<{ role: string; toolName?: string; isError?: boolean }> }>)
      .flatMap((t) => t.messages).find((m) => m.role === "toolResult" && m.toolName === "web_fetch");
    expect(tr?.isError).toBe(true);
    expect(JSON.stringify(tr)).toMatch(/公开|受限|私有|内网|本地|public|private/i);
    const cap = await f.hub.capabilities.configure({
      ...dc(baseUrl), adapter: OAI_A, commandId: "tc", allowTaskGeneration: false,
    });
    const inp = await f.hub.capabilities.requestInput(cap.id, "secret", cid);
    await f.hub.capabilities.submitInput(inp.id, cid, { secret: KEY });
    const before = (await f.hub.getTopicView("root")).messages;
    eq([await pSt(`/${cap.id}/check`, {}), up.requests.filter((r) => r.pathname === "/v1/images/generations")], [200, []]);
    const tReq = { clientId: cid, commandId: "g1", prompt: "A red circle" };
    const j1 = await api.post<MediaJob>(`${P}/${cap.id}/test`, tReq);
    expect((await api.post<MediaJob>(`${P}/${cap.id}/test`, tReq)).data.id).toBe(j1.data.id);
    await waitJob(j1.data.id, true);
    eq([
      (await f.hub.capabilities.snapshot()).capabilities.find((c) => c.id === cap.id)!.allowTaskGeneration,
      (await f.hub.getTopicView("root")).messages,
    ], [false, before]);
    await rej(f.hub.mediaJobs.create({
      operationId: "denied", capabilityId: cap.id, kind: "image", prompt: "x",
      source: await f.hub.mediaSource(Number(f.hub.rootConversation.id)),
    }), { code: "media_task_generation_not_allowed" });
    const defJ = await api.post<MediaJob>(`${P}/${cap.id}/test`, { clientId: cid, commandId: "g2" });
    expect(defJ.data.prompt).toBe("画一只正在吃甜筒的猫");
    await waitJob(defJ.data.id);
    const gens = up.requests.filter((r) => r.pathname === "/v1/images/generations");
    eq([
      gens.map((r) => JSON.parse(r.text).prompt), gens[0]!.headers.authorization,
    ], [["A red circle", "画一只正在吃甜筒的猫"], `Bearer ${KEY}`]);
  });
});

describe("image model isolation, contracts, adapters, payloads & errors", () => {
  const mCfg = (): KuloModelConfig => ({
    baseUrl: IMG_M, apiMode: "openai-completions", defaultProvider: AM, defaultModel: VC,
    thinkingLevel: "off", contextWindow: 100_000, gatewayDisabled: true,
    compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 20_000, backgroundTokens: 30_000 },
    customProviders: [{
      id: AM, name: "M", api: "openai-completions", baseUrl: IMG_M,
      models: [{ id: VC, modalities: ["text", "image"] }, { id: FLARE }, OUT_M],
    }],
  });
  const mkDoc = (): KuloDurableSettings =>
    ({ ...KuloSettingsDoc.definition.initial(), initialized: true, model: mCfg() });

  it("isolates non-chat models, protects same-origin keys, and migrates gateway & Vertex syncs", async () => {
    const stubFetch = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => jRes(body)));
    eq([
      isConversationModel({ id: VC, purpose: "chat", outputModalities: ["text"] }),
      isImageGenerationModel({ id: "image-understanding-chat" }), isImageGenerationModel(OUT_M),
    ], [true, false, true]);
    for (const id of [
      "gpt-image-2.5-sunburst", `openai/${FLARE}`, BAN,
      "models/gemini-2.5-flash-image", "google/gemini-3-pro-image-preview",
    ]) expect(isImageGenerationModel({ id }), id).toBe(true);
    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-iso-") });
    const mIds = (p: string) => pm.models.getModels(p).map((m) => m.id);
    const keyOf = (u: string) => pm.resolveServiceApiKey(AM, FLARE, u);
    pm.syncProviders(mCfg(), {});
    eq(mIds(AM), [VC]);
    stubFetch({
      data: [
        { id: "up-render", architecture: { input_modalities: ["text"], output_modalities: ["image"] } },
        { id: "up-chat", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
        { id: "gpt-image-2.6-sunburst" },
      ],
    });
    await pm.credentials.modify(AM, async () => makeApiKeyCred("k-m", { KULO_API_KEY_ORIGIN: "https://img-m.example" }));
    const cat = await pm.discoverModels({ providerId: AM, api: "openai-completions" });
    mo(cat.models.find((m) => m.id === "up-render"), { purpose: "image", outputModalities: ["image"] });
    await pm.models.refresh({ providers: [AM], force: true, allowNetwork: true });
    eq([mIds(AM), await keyOf(IMG_M), await keyOf("https://other.example/v1")], [[VC, "up-chat"], "k-m", undefined]);
    await pm.credentials.modify(AM, async () => makeOAuthCred("a", "r", Date.now() + 60_000));
    expect(await keyOf(IMG_M)).toBeUndefined();
    stubFetch({
      models: [
        { name: `models/${BAN}`, supportedGenerationMethods: ["interactions"] },
        { name: "models/custom-photo", supportedGenerationMethods: ["generateImages"] },
        { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
      ],
    });
    const gDisc = await pm.discoverModels({ api: "google-generative-ai", baseUrl: "https://gem.example/v1beta" });
    eq(gDisc.models.map((m) => [m.id, m.purpose]), [[BAN, "image"], ["custom-photo", "image"]]);
    const doc = mkDoc();
    const role = { label: "W", whenToUse: "W", prompt: "W", provider: AM };
    for (const id of [FLARE, VCR]) expect(() => applySettingsBlockUpdate(doc, "model", 1, { defaultModel: id })).toThrow(/图像/);
    expect(() => applySettingsBlockUpdate(doc, "roles", 1, { w: { ...role, modelId: VCR } })).toThrow(/图像/);
    expect(() => applySettingsBlockUpdate(doc, "roles", 1, { w: { ...role, modelId: VC } })).not.toThrow();
    const rt = createModels();
    rt.setProvider(fauxProvider({ provider: AM, models: [{ id: VC }, { id: FLARE }] }).provider);
    expect(withThinkingLevelModels(rt).getModel(AM, FLARE)).toBeUndefined();
    expect(() => resolveModelThinkingSelection(rt, AM, VCR, "off", mCfg())).toThrow(/图像/);
    const newProv = {
      id: "api-new", name: "N", api: "openai-completions" as const, baseUrl: "https://newapi.example.com/v1",
      models: [
        { id: "chat-main", purpose: "chat" },
        { id: "gpt-4o-mini-tts", purpose: "tts", protocolAdapter: "openai-speech", voices: ["alloy"] },
        { id: "gpt-4o-transcribe", purpose: "asr", protocolAdapter: "openai-asr" },
        { id: "gpt-4o-realtime-preview", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
        { id: FLS, purpose: "image", protocolAdapter: GEM_A },
      ] as CustomModelConfig[],
    };
    pm.syncProviders({ ...mCfg(), defaultModel: "chat-main", customProviders: [newProv] }, {});
    eq(mIds("api-new"), ["chat-main"]);
    const d2 = mkDoc();
    Object.assign(d2.model, { customProviders: [newProv], defaultProvider: "api-new" });
    for (const id of ["gpt-4o-mini-tts", "gpt-4o-transcribe", "gpt-4o-realtime-preview", FLS]) {
      expect(() => applySettingsBlockUpdate(structuredClone(d2), "model", 1, { defaultModel: id }))
        .toThrow(/不能设为默认对话|图像/);
    }
    const f = await openSetup();
    const caps = new KuloCapabilities({
      harness: f.harness, credentials: new FileCredentialStore(path.join(useTempDir("kulo-sync-"), "c.json")),
      resolveProviderApiKey: async (_p, u) =>
        (u.includes("newapi.example.com") || u.includes("googleapis.com") ? "k-s" : undefined),
      envs: () => [], browser: async () => { throw new Error("unused"); },
    });
    await caps.syncProviderImageModels([newProv]);
    const sNew = await caps.snapshot();
    mo(sNew.connections[0], { adapter: GEM_A, baseUrl: "https://newapi.example.com/v1beta", hasCredential: true });
    const gwF = vi.fn(async () => jRes({
      id: "ix", status: "completed",
      steps: [{ type: "model_output", content: [{ type: "image", mime_type: IPNG, data: PNG64 }] }],
    }));
    expect(await generateImage({
      job: mkJob({
        capabilityId: sNew.capabilities[0]!.id, connectionId: sNew.connections[0]!.id,
        adapter: GEM_A, modelId: FLS, imageProfile: sNew.capabilities[0]!.imageProfile,
      }),
      connection: sNew.connections[0]!, apiKey: "k-s", inputs: [], fetcher: gwF as unknown as typeof fetch,
    })).toHaveLength(1);
    const [gwU, gwI] = gwF.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(String(gwU)).toBe("https://newapi.example.com/v1beta/interactions");
    mo(gwI.headers, { "x-goog-api-key": "k-s", Authorization: "Bearer k-s" });
    const vProv = {
      id: "api-v", name: "V", preset: "google-vertex", api: "google-vertex" as const,
      baseUrl: VB, vertexProject: "demo-proj", vertexLocation: "global",
      models: [
        { id: "gemini-3.8-flash" },
        { id: BAN, purpose: "image" as const, protocolAdapter: GEM_A },
        { id: FLS, purpose: "image" as const, protocolAdapter: GEM_A },
      ],
    };
    const vd = mkDoc();
    applySettingsBlockUpdate(vd, "model", 1, {
      customProviders: [vProv], defaultProvider: "api-v", defaultModel: "gemini-3.8-flash",
    });
    expect(vd.model.customProviders![0]!.models[1]?.protocolAdapter).toBe(VTX_A);
    pm.syncProviders(vd.model, {});
    mo((await pm.getProviderCatalogItem("api-v")).models[2], {
      protocolAdapter: VTX_A, imageProfile: { maxReferences: 14, supportsEdit: true },
    });
    await caps.syncProviderImageModels([{ ...vProv, models: vProv.models.slice(1) }]);
    const banId = (await caps.snapshot()).capabilities.find((c) => c.modelId === BAN)!.id;
    await f.harness.commit(async (tx) => {
      const st = await tx.doc(KuloCapabilitiesDoc);
      delete st.capabilities[banId];
      st.dismissedModelCapabilities = { [banId]: "legacy-v1beta" };
      st.connections["old-v1beta"] = {
        id: "old-v1beta", name: "V", adapter: GEM_A, baseUrl: `${VB}/v1beta`,
        origin: VB, credentialProviderId: "api-v", revision: 1,
      };
    }, CTX);
    await caps.syncProviderImageModels([{ ...vProv, models: vProv.models.slice(1) }]);
    const healed = await caps.snapshot();
    eq([healed.capabilities.some((c) => c.modelId === BAN), healed.connections.some((c) => c.id === "old-v1beta")], [true, false]);
  });

  it("enforces profiles, custom templates, OpenRouter/native adapters, payloads, and errors", async () => {
    mo(getImageModelProfile(GEM_A, BAN), { thinkingLevels: ["minimal", "medium", "high"], maxReferences: 14 });
    const lite = getImageModelPreset(GEM_A, "gemini-3.1-flash-lite-image")!;
    const vBan = getImageModelPreset(VTX_A, `publishers/google/models/${BAN}`)!;
    mo(vBan, { adapter: VTX_A, baseUrl: `${VB}/v1`, modelId: BAN });
    const [o15, o26] = [getImageModelProfile(OAI_A, "gpt-image-1.5")!, getImageModelProfile(OAI_A, FLARE)!];
    eq([
      getImageModelProfile(GEM_A, "gemini-3-pro-image")?.thinkingLevels, lite.defaults.size,
      getImageModelProfile(GEM_A, "gemini-2.5-flash-image")?.sizes,
      isOfficialVertexBaseUrl("https://aiplatform.us.rep.googleapis.com"),
      isOfficialVertexBaseUrl("https://aiplatform.eu.rep.googleapis.com/v1"),
      isOfficialVertexBaseUrl("https://aiplatform.googleapis.com.evil.example"),
      resolveVertexImageBaseUrl(VB, { vertexProject: "demo-proj", vertexLocation: "global" }),
      resolveVertexImageBaseUrl(`${VB}/v1beta`), resolveVertexImageBaseUrl(`${VB}/v1beta1`),
      cleanGoogleImageModelId(`publishers/google/models/${BAN}`),
      normP({ size: "1536x864" }, o26, OAI_A).size, getImageModelProfile(OAI_A, "gpt-image-future"),
    ], [[], "1024px", [], true, true, false, VP, `${VB}/v1`, `${VB}/v1beta1`, BAN, "1536x864", undefined]);
    for (const [params, prof, ad] of [
      [{ size: "4K" }, lite.profile, lite.adapter], [{ grounding: true }, lite.profile, lite.adapter],
      [{ count: 2 }, vBan.profile, VTX_A], [{ size: "1536x864" }, o15, OAI_A],
      [{ size: "00x00" }, o26, OAI_A], [{ format: "gif", outputCompression: 80 }, o26, OAI_A],
      [{ format: "svg", count: 2 }, o26, OAI_A], [{ format: "jpeg", background: "transparent" }, o26, OAI_A],
    ] as const) expect(() => normP(params as never, prof, ad)).toThrow();
    mo(normP({ format: "gif", frameCount: 9, frameDurationMs: 200 }, o26, OAI_A), { frameCount: 9, frameDurationMs: 200 });
    const cust: CustomImageAdapter = {
      auth: { type: "bearer" }, generate: { path: "gen", body: { prompt: "{{prompt}}" } },
      response: { imagesPath: "data", base64Path: "enc" },
    };
    const valC = (ex: Partial<CustomImageAdapter>) => validateCustomImageAdapter({ ...cust, ...ex });
    eq(valC({}), cust);
    expect(valC({
      referenceTemplate: { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } },
    }).referenceTemplate).toBeDefined();
    for (const bad of [
      ...["https://e.test", "//e.test", "../gen", "%2e%2e/gen", "gen?api_key=s"].map((p) => ({ generate: { ...cust.generate, path: p } })),
      { generate: { ...cust.generate, body: { prompt: "{{process.env.SECRET}}" } } },
      { response: { imagesPath: "__proto__.data", base64Path: "enc" } },
      ...["{{parameters.custom.private}}", "{{reference.__proto__}}", JSON.parse('{"__proto__":"x"}')]
        .map((referenceTemplate) => ({ referenceTemplate })),
    ]) expect(() => valC(bad as Partial<CustomImageAdapter>)).toThrow();
    const rProv = () => mkP("saved", { baseUrl: OR });
    const dAd = (p: ProviderCatalogItem, ms: ProviderModelItem[], fetch: typeof globalThis.fetch) =>
      discoverImageProviderAdapters(p, ms, { fetch });
    const en = (values: string[]) => ({ type: "enum", values });
    const rg = (min: number, max: number) => ({ type: "range", min, max });
    const defSup = {
      output_format: en(["png", "jpeg"]), aspect_ratio: en(["auto", "16:9"]), resolution: en(["1K", "2K"]),
      quality: en(["auto", "high"]), background: en(["auto", "opaque", "transparent"]),
      n: rg(1, 2), input_references: rg(0, 3), seed: { type: "boolean" },
    };
    const entry = (id = "v/fresh", sup: Record<string, unknown> = defSup) => ({
      id, name: "F",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
      supported_parameters: sup,
    });
    const fOr = vi.fn(async () => jRes({ data: [entry()] }));
    const orRes = await dAd(rProv(), [mkM(VC)], fOr);
    const [orU, orI] = fOr.mock.calls[0]! as unknown as [string, RequestInit];
    const orH = new Headers(orI.headers);
    const fm = orRes.models[0]!;
    eq([orU, orI.redirect, orH.get("authorization"), orH.get("cookie"), fm.needsConfiguration],
      [`${OR}/images/models`, "error", null, null, undefined]);
    mo(fm, { adapter: CUS_A, maxOutputs: 2 });
    const conn: MediaConnectionView = {
      id: "rc", name: "R", adapter: CUS_A, baseUrl: OR, origin: "https://openrouter.ai",
      hasCredential: true, revision: 1, customAdapter: fm.customAdapter,
    };
    const fGen = vi.fn(async () => jRes({ data: [{ b64_json: PNG64, media_type: IPNG }] }));
    mo(await customImageRequest({
      job: mkJob({
        modelId: fm.model.id, prompt: "Repaint", inputAssetIds: ["a", "b"],
        parameters: { ...fm.defaults, custom: { seed: 42 } }, imageProfile: fm.imageProfile,
      }),
      connection: conn, apiKey: "k-r", fetcher: fGen,
      inputs: ["a", "b"].map((id) => ({ id, name: `${id}.png`, mimeType: IPNG, bytes: PNG })),
    }), { status: "completed", outputs: [{ mimeType: IPNG, bytes: PNG }] });
    mo(JSON.parse((fGen.mock.calls[0] as unknown as [URL, RequestInit])[1].body as string), {
      seed: 42,
      input_references: [0, 1].map(() => ({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG64}` } })),
    });
    const capE = entry(`openai/${FLARE}`, {
      output_format: en(["png", "gif"]), input_references: rg(0, 99), n: rg(1, 10),
    });
    mo((await dAd(rProv(), [], async () => jRes({ data: [capE] }))).models[0], {
      maxOutputs: 8, imageProfile: { maxReferences: 16, supportsTransparency: false, supportsComplexity: false },
    });
    const filt = await dAd(rProv(), [], async () => jRes({
      data: [
        entry("u/def", {}), entry("v/edit", { ...defSup, input_references: rg(1, 8) }),
        entry(`google/${BAN}`, { resolution: en(["1K"]), input_references: rg(0, 14) }),
        { ...entry("chat"), architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        entry("v/bad?s=1"),
      ],
    }));
    eq(filt.models.map((m) => m.model.id), ["u/def", "v/edit", `google/${BAN}`]);
    expect(filt.models[1]!.configurationReason).toContain("参考图");
    expect(filt.models[2]!.configurationReason).toContain("输出格式");
    const noF = vi.fn();
    for (const [u, api, id, want] of [
      [OAI, "openai-responses", "gpt-image-2.5-flare", OAI_A], [GEM, "google-generative-ai", BAN, GEM_A],
      [VP, "google-vertex", BAN, VTX_A], [`${VB}/v1`, "google-vertex", FLS, VTX_A],
    ] as const) {
      mo(await dAd(mkP("p", { baseUrl: u, api: undefined, builtin: true }), [mkM(id, { api })], noF), {
        source: "native-image-api", models: [expect.objectContaining({ adapter: want })],
      });
    }
    for (const badU of [
      "https://gw.example/v1", "https://openrouter.ai.evil.example/api/v1",
      "https://aiplatform.googleapis.com.evil.example/v1", `${OR}?t=1`, "https://openrouter.ai/other",
    ]) {
      const r = await dAd(mkP("openrouter", { baseUrl: badU, preset: "openrouter" }), [mkM(FLARE)], noF);
      eq([r.source, r.models[0]?.needsConfiguration, r.models[0]?.customAdapter],
        ["configuration-required", true, undefined]);
    }
    expect((await dAd(mkP("p", { baseUrl: OR, authType: "oauth" }), [mkM(FLARE)], noF)).models[0]?.needsConfiguration).toBe(true);
    expect(noF).not.toHaveBeenCalled();
    for (const res of [new Response("no", { status: 403 }), jRes({ data: [] }), new Response("bad")]) {
      const d = await dAd(rProv(), [mkM(FLARE)], async () => res);
      if (d.error) expect(d.models[0]?.needsConfiguration).toBe(true);
      else eq(d.models, []);
    }
    const pSafe = entry("v/safe", {
      ...defSup,
      ...JSON.parse(
        '{"authorization":{"type":"enum","values":["s"]},'
        + '"__proto__":{"type":"enum","values":["b"]},'
        + '"guidance":{"type":"range","min":1,"max":20}}',
      ),
    });
    eq((await dAd(rProv(), [], async () => jRes({ data: [pSafe] }))).models[0]!.imageProfile.parameters!.map((p) => p.key),
      ["seed", "guidance"]);
    expect((await dAd(rProv(), [], async () => new Response(" ".repeat((2 << 20) + 1)))).error).toBeDefined();
    const mkPng = (w = 8, h = 8, tail: number[] = []) => {
      const b = Buffer.from(
        "89504e470d0a1a0a0000000d4948445200000000000000000802000000000000000000000049454e44ae426082",
        "hex",
      );
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return Buffer.concat([b, Buffer.from(tail)]).toString("base64");
    };
    const mkJpg = (t: number[] = []) => Buffer.concat([
      Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex"), Buffer.from(t),
    ]).toString("base64");
    const mkGif = (ver = "89a", w = 4, h = 4, t: number[] = []) => {
      const b = Buffer.alloc(14 + t.length);
      b.write(`GIF${ver}`, 0);
      b.writeUInt16LE(w, 6);
      b.writeUInt16LE(h, 8);
      b[13] = 0x3b;
      Buffer.from(t).copy(b, 14);
      return b.toString("base64");
    };
    const mkW = (k: "VP8 " | "VP8L" | "VP8X", odd = false) => {
      const bd = k === "VP8 " ? Buffer.from("1111119d012a111111111111111111", "hex")
        : k === "VP8L" ? Buffer.from("2f00000000aabb", "hex") : Buffer.alloc(10);
      const r = Buffer.alloc(20 + bd.length + (odd && bd.length % 2 ? 1 : 0));
      r.write("RIFF", 0);
      r.writeUInt32LE(12 + bd.length, 4);
      r.write(`WEBP${k}`, 8);
      r.writeUInt32LE(bd.length, 16);
      bd.copy(r, 20);
      return r.toString("base64");
    };
    eq([
      [IPNG, "image/jpeg", "image/jpg", "image/webp", "image/gif"].every((m) => VISION_IMAGE_MIMES.has(m)),
      ["image/svg+xml", "image/heic", "image/bmp"].some((m) => VISION_IMAGE_MIMES.has(m)),
    ], [true, false]);
    const [p, j, g89, wl] = [mkPng(), mkJpg(), mkGif("89a", 10, 20, [0]), mkW("VP8L", true)];
    for (const s of [
      p, mkPng(16, 16, [0, 0, 0, 0]), j, mkJpg([0, 0]), mkGif("87a"), g89, mkW("VP8 ", true), wl, mkW("VP8X"),
    ]) expect(isImgBin(s)).toBe(true);
    expect(isImgBin(p, "image/jpeg")).toBe(true);
    for (const u of [
      `data:image/jpeg;base64,${p}`, `data:image/jpg;base64,${j}`,
      `data:image/webp;base64,${wl}`, `data:image/gif;base64,${g89}`,
    ]) expect(isImgUrl(u)).toBe(true);
    const noIend = Buffer.from(
      "89504e470d0a1a0a0000000d494844520000001000000010080200000000000000736b", "hex",
    ).toString("base64");
    const over = "A".repeat(Math.ceil((MAX_VERIFIED_IMAGE_BYTES + 3) / 3) * 4);
    const wTail = Buffer.concat([Buffer.from(mkW("VP8X"), "base64"), Buffer.from([1, 2, 3])]).toString("base64");
    for (const [b, m] of [
      [mkPng(0, 8), IPNG], [mkGif("89a", 0, 4), "image/gif"], [noIend, IPNG],
      [mkPng(8, 8, [0x73, 0x6b]), IPNG], [mkJpg([0x41]), "image/jpeg"],
      [mkGif("89a", 4, 4, [0x41]), "image/gif"], [wTail, "image/webp"], [p, "image/svg+xml"],
      [`${p.slice(0, 20)}!${p.slice(21)}`, IPNG], [p.slice(0, -1), IPNG], [over, IPNG],
    ] as const) expect(isImgBin(b, m)).toBe(false);
    eq([isImgUrl(`data:image/svg+xml;base64,${p}`), isImgUrl("data:image/png;base64,[消息过长，敏感内容已隐藏]")], [false, false]);
    const url = `data:image/png;base64,${p}`;
    for (const [o, k, v, want] of [
      [{ type: "image", mimeType: IPNG, data: p }, "data", p, true],
      [{ type: "base64", media_type: IPNG, data: p }, "data", p, true],
      [{ type: "image", mime_type: IPNG, data: p }, "data", p, true],
      [{ type: "image", format: "png", data_base64: p }, "data_base64", p, true],
      [{ type: "input_image", image_url: url }, "image_url", url, true],
      [{ type: "image_url", imageUrl: url }, "imageUrl", url, true],
      [{ url }, "url", url, true], [[url], "images", url, true],
      [{ type: "text", text: url }, "text", url, false],
      [{ type: "image", format: "svg", data_base64: p }, "data_base64", p, false],
    ] as const) expect(isImgBox(o, k, v)).toBe(want);
    const kErr = (detail: string) => describeKuloError({ reason: "model_error", detail });
    const t55 = describeKuloError({
      reason: "model_error", modelId: "gpt-5.4",
      detail: '400 {"error":{"message":"Invalid value: \'data:image/png;base64,'
        + '[消息过长，敏感内容已隐藏]\'. Expected a base64-encoded image","code":"invalid_value"}}',
    });
    mo(t55, { kind: "image_payload_invalid", statusCode: 400, suggestModelSettings: false, retryable: true });
    eq([t55.hint.includes("无需切换模型"), t55.hint.includes("模型设置")], [true, false]);
    for (const d of [
      '400 {"error":{"message":"Invalid base64 image_url."}}', "400 Image exceeds 5 MB maximum",
      "400 invalid image input: could not decode", "400 Unsupported image format: image/bmp",
      "413 Image is too large", "400 Error while downloading image_url", "422 Invalid image provided",
    ]) mo(kErr(d), { kind: "image_payload_invalid", suggestModelSettings: false });
    eq([
      kErr("400 Invalid value for temperature: 3.5").kind,
      kErr("400 max_tokens exceeds maximum of 8192").kind,
    ], ["unknown", "unknown"]);
    for (const d of [
      "400 vision pipeline temporary failure",
      "400 multimodal request missing required field messages",
    ]) expect(kErr(d).kind).not.toBe("multimodal_unsupported");
    for (const d of [
      "400 This model does not support image input.", "400 image_url is only supported by certain models.",
      "400 vision is not supported for this model", "400 No endpoints found that support image input",
      "400 unknown variant `image_url`, expected `text`", "400 当前模型不支持图片理解",
    ]) mo(kErr(d), { kind: "multimodal_unsupported", suggestModelSettings: true });
    setLanguage("en");
    for (const [detail, want] of [
      ["400 Invalid base64 image_url", {
        kind: "image_payload_invalid", title: "Invalid or oversized image payload", suggestModelSettings: false,
      }],
      ["400 This model does not support image input.", {
        kind: "multimodal_unsupported", title: "This model does not support images", suggestModelSettings: true,
      }],
    ] as const) mo(describeLocalizedKuloError({ reason: "model_error", detail }), want);
  });
});
