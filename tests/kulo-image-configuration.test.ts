import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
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
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import {
  ImageConfigurationDoc, KuloImageConfiguration,
} from "../packages/hub/src/image-configuration.js";
import { discoverImageProviderAdapters } from "../packages/hub/src/image-provider-adapters.js";
import { customImageRequest, generateImage } from "../packages/hub/src/media-adapters.js";
import {
  resolveModelThinkingSelection, withThinkingLevelModels,
} from "../packages/hub/src/models.js";
import { FileCredentialStore, KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  applySettingsBlockUpdate, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { describeLocalizedKuloError } from "../packages/web/src/kulo-error.js";
import { setLanguage } from "../packages/web/src/kulo-i18n.js";
import { createHubFixture, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const CTX = BACKGROUND_CONTEXT;
const KEY = "synthetic-img-key";
const NTOK = "img-node-tok";
const PNG64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG64, "base64");
const OAI = "https://api.openai.com/v1";
const GEM = "https://generativelanguage.googleapis.com/v1beta";
const VB = "https://aiplatform.googleapis.com";
const VP = `${VB}/v1/projects/demo-proj/locations/global`;
const OR = "https://openrouter.ai/api/v1";
const FLARE = "gpt-image-2.6-flare";
const BAN = "gemini-nano-banana-2.1";
const FLS = "gemini-3.1-flash-image-preview";
const OUT_M: CustomModelConfig = {
  id: "vendor-custom-render", purpose: "image", outputModalities: ["image"],
};
const SCTX = {
  module: "capabilities" as const, appearance: "light" as const,
  hasUnsavedChanges: false, clientId: "img-http",
};

const mkCfg = (
  ex: Partial<ImageCapabilityConfiguration> = {},
): ImageCapabilityConfiguration => ({
  adapter: "openai-image", name: "Img", modelId: FLARE,
  baseUrl: "https://images.example/v1", ...ex,
});
const mkM = (id: string, ex: Partial<ProviderModelItem> = {}): ProviderModelItem => ({
  id, name: id, modalities: ["text", "image"], vision: true, reasoning: false,
  supportedThinkingLevels: ["off"], contextWindow: 100_000, maxTokens: 10_000, ...ex,
});
const mkP = (id: string, ex: Partial<ProviderCatalogItem> = {}): ProviderCatalogItem => ({
  id, name: id, builtin: false, api: "openai-completions", baseUrl: OAI,
  authenticated: true, authType: "api_key", supportsApiKey: true,
  supportsOAuth: false, models: [], ...ex,
});
const jRes = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const mkJob = (ex: Partial<MediaJob>): MediaJob => ({
  id: "mj", operationId: "o", capabilityId: "c", capabilityRevision: 1,
  connectionId: "rc", adapter: "custom-image", modelId: FLARE, kind: "image",
  prompt: "p", inputAssetIds: [], format: "png", count: 1,
  source: { conversationId: 1, topicId: "root" }, status: "running",
  assets: [], createdAt: 1, updatedAt: 1, ...ex,
});

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) =>
    path.basename(String(f)) === ".env" ? false : ex(f),
  );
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
  const harness = await Harness.open(
    new MemoryStorage(), { models, registry: createRegistry() }, CTX,
  );
  await harness.root(CTX, { agent: { model: { provider: "s", modelId: "c" } } });
  registerCleanup(() => harness.close(CTX));
  const state = { providers: [mkP("api-img")] };
  const caps = new KuloCapabilities({
    harness, credentials: new FileCredentialStore(path.join(dir, "c.json")),
    envs: () => [], browser: async () => { throw new Error("unused"); },
    resolveProviderApiKey: async (id, url) => state.providers.some((p) =>
      p.id === id && p.baseUrl && new URL(p.baseUrl).origin === new URL(url).origin &&
      p.authenticated && p.authType === "api_key",
    ) ? KEY : undefined,
  });
  const discover = vi.fn(async (_r: DiscoverModelsRequest): Promise<DiscoverModelsResponse> => ({
    ok: true, latencyMs: 0, models: [mkM(FLARE), mkM("vision-chat")],
  }));
  const setup = new KuloImageConfiguration({
    harness, capabilities: caps, providers: async () => state.providers,
    discover, onChanged: vi.fn(),
  });
  const upd = (config: ImageCapabilityConfiguration, rev?: number) =>
    setup.updateDraft({ clientId: "a", expectedRevision: rev, config });
  const save = (rev: number, commandId = "s1", clientId = "a") =>
    setup.saveDraft({ clientId, expectedRevision: rev, commandId });
  const imp = (discoveryId: string, candidateIds: string[], commandId: string, ex = {}) =>
    setup.importModels({ clientId: "a", discoveryId, candidateIds, commandId, ...ex });
  const disc = (ids?: string[], c = "a") => setup.discover(c, ids);
  return { harness, setup, caps, state, discover, upd, save, imp, disc };
}

describe("image configuration workspace & HTTP management", () => {
  it("manages drafts, CAS, secret/proto guards, idempotent saves, and discovery/import", async () => {
    const f = await openSetup();
    const d1 = await f.upd(mkCfg({ name: "", modelId: "", baseUrl: "" }), 0);
    expect([d1.revision, (await f.setup.workspace("b")).draft]).toEqual([1, undefined]);
    await expect(f.save(1, "inc")).rejects.toMatchObject({ status: 400 });

    const d2 = await f.upd(mkCfg({ name: "Filled" }), 1);
    await expect(f.upd(mkCfg({ name: "Stale" }), 1))
      .rejects.toMatchObject({ status: 409, code: "image_draft_conflict" });
    await expect(f.setup.discardDraft("a", 1)).rejects.toMatchObject({ status: 409 });
    await f.setup.discardDraft("a", d2.revision);
    const d3 = await f.upd(mkCfg({ name: "New" }));
    expect(d3.revision).toBeGreaterThan(d2.revision);
    await expect(f.upd(mkCfg(), d2.revision)).rejects.toMatchObject({ status: 409 });
    await f.setup.discardDraft("a", d3.revision);

    for (const ex of [
      { apiKey: KEY }, { baseUrl: `https://u:${KEY}@images.example/v1` },
      { baseUrl: `https://images.example/v1?api_key=${KEY}` },
      { defaults: { custom: { access_token: KEY } } },
      { customAdapter: { generate: { headers: { Authorization: KEY } } } },
      JSON.parse('{"defaults":{"custom":{"__proto__":{"polluted":true}}}}'),
      { routing: { constructor: { polluted: true } } },
      { imageProfile: { formats: "png" } },
      { imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0, parameters: {} } },
      { defaults: [] },
    ]) {
      await expect(f.upd({ ...mkCfg(), ...ex } as ImageCapabilityConfiguration))
        .rejects.toMatchObject({ status: 400 });
    }
    const docJson = JSON.stringify(await f.harness.snapshot(ImageConfigurationDoc, CTX)) ?? "";
    expect(docJson).not.toContain(KEY);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const d4 = await f.upd(mkCfg());
    const [s1, s2] = await Promise.all([f.save(d4.revision), f.save(d4.revision)]);
    expect(s2).toEqual(s1);
    expect(s1.input).toMatchObject({ clientId: "a", capabilityId: s1.capability.id, kind: "secret" });
    expect([(await f.caps.listInputs("a")).length, (await f.caps.listInputs("b")).length])
      .toEqual([1, 0]);
    await expect(f.save(d4.revision + 1))
      .rejects.toMatchObject({ code: "image_setup_command_conflict" });
    await expect(f.save(d4.revision, "s1", "b"))
      .rejects.toMatchObject({ code: "image_draft_conflict" });

    f.state.providers = [
      mkP("api-img", { models: [mkM("gpt-image-2.5-sunburst"), mkM("vision-chat")] }),
      mkP("sub", { authType: "oauth", supportsOAuth: true }),
      mkP("off", { authenticated: false }),
      mkP("google", { api: "google-generative-ai", baseUrl: GEM }),
    ];
    f.discover.mockImplementation(async (r) => ({
      ok: true, latencyMs: 0,
      models: r.providerId === "google"
        ? [mkM(`models/${BAN}`), mkM("models/gemini-chat")]
        : [
          mkM("fresh-render", { purpose: "image", outputModalities: ["image"] }),
          mkM(`${FLARE}?bad`), mkM("vision-chat"),
        ],
    }));
    const found = await f.disc();
    expect(f.discover.mock.calls.map(([r]) => r.providerId)).toEqual(["api-img", "google"]);
    expect(found.candidates.map((c) => c.modelId))
      .toEqual(["fresh-render", "gpt-image-2.5-sunburst", BAN]);
    expect(found.candidates.every((c) => c.id !== c.modelId)).toBe(true);
    expect((await f.setup.workspace("b")).discovery).toBeUndefined();
    expect((await f.setup.workspace()).providers.find((p) => p.id === "sub")?.imageSupported)
      .toBe(false);
    await expect(f.disc(["sub"])).rejects.toMatchObject({ code: "image_provider_unavailable" });

    f.state.providers = [mkP("api-img", { models: [mkM("gpt-image-2.5-flare")] })];
    f.discover.mockResolvedValueOnce({ ok: false, latencyMs: 0, models: [] });
    expect(await f.disc()).toMatchObject({
      status: "partial", candidates: [expect.objectContaining({ modelId: "gpt-image-2.5-flare" })],
    });

    f.state.providers = [mkP("gw", { baseUrl: "https://gateway.example/v1" })];
    f.discover.mockResolvedValue({ ok: true, latencyMs: 0, models: [mkM(FLARE)] });
    const gwf = await f.disc();
    expect(gwf.candidates[0]).toMatchObject({ needsConfiguration: true, adapter: "custom-image" });
    expect((await f.imp(gwf.id, [gwf.candidates[0]!.id], "gw")).added).toEqual([]);

    f.state.providers = [mkP("openai", {
      builtin: true, api: undefined, models: [mkM("vision-chat", { api: "openai-responses" })],
    })];
    const bf = await f.disc();
    expect(f.discover).toHaveBeenCalledWith({ providerId: "openai", api: "openai-responses" });
    const cId = bf.candidates[0]!.id;
    await expect(f.imp(bf.id, [cId], "i1", { allowTaskGeneration: "true" }))
      .rejects.toMatchObject({ code: "invalid_image_generation_permission" });
    await expect(f.imp(bf.id, [bf.candidates[0]!.modelId], "i1"))
      .rejects.toMatchObject({ code: "image_candidate_unavailable" });
    await expect(f.imp(bf.id, [cId], "i1", { clientId: "b" }))
      .rejects.toMatchObject({ code: "image_discovery_changed" });
    const b2 = await f.disc();
    await expect(f.imp(bf.id, [cId], "i1")).rejects.toMatchObject({ code: "image_discovery_changed" });
    const c2 = b2.candidates[0]!.id;
    f.state.providers[0]!.baseUrl = "https://changed.example/v1";
    expect((await f.imp(b2.id, [c2], "i2")).added).toEqual([]);
    f.state.providers[0]!.baseUrl = b2.candidates[0]!.baseUrl;
    const bWin = await f.disc(undefined, "b");
    const [w1, w2] = await Promise.all([
      f.imp(b2.id, [c2], "i2", { allowTaskGeneration: true }),
      f.imp(bWin.id, [bWin.candidates[0]!.id], "i2", { clientId: "b", allowTaskGeneration: false }),
    ]);
    expect([w1.added[0]!.allowTaskGeneration, w2.added[0]!.id]).toEqual([true, w1.added[0]!.id]);

    f.state.providers = [
      mkP("v1", { api: "google-vertex", baseUrl: VB, vertexProject: "demo-proj", vertexLocation: "global" }),
      mkP("vb", { api: "google-vertex", baseUrl: VB, vertexProject: "demo-proj" }),
    ];
    f.discover.mockResolvedValue({
      ok: true, latencyMs: 0, models: [mkM(BAN), mkM(FLS), mkM("gemini-3.8-flash")],
    });
    const ws = await f.setup.workspace("a");
    expect(ws.providers.find((p) => p.id === "v1")).toMatchObject({ imageSupported: true, baseUrl: VP });
    expect(ws.providers.find((p) => p.id === "vb")?.imageSupported).toBe(false);
    const vf = await f.disc(["v1"]);
    expect(vf.candidates.map((c) => [c.modelId, c.adapter]))
      .toEqual([[BAN, "vertex-image"], [FLS, "vertex-image"]]);
    expect((await f.imp(vf.id, [vf.candidates[0]!.id], "vi", { allowTaskGeneration: true })).added)
      .toHaveLength(1);
    expect((await f.setup.workspace("a")).discovery!.candidates[0]!.alreadyAdded).toBe(true);
  });

  it("enforces HTTP auth, validation, Settings Assistant draft, web_fetch SSRF, and /test", async () => {
    const up = await createMockHttpServer({
      "POST /v1/images/generations": () => ({ data: [{ b64_json: PNG64 }] }),
      "*": () => ({ id: FLARE }),
    });
    const baseUrl = `${up.origin}/v1`;
    const faux = fauxProvider({ provider: "openai", models: [{ id: "img-chat" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(faux));
    const transcripts: unknown[] = [];
    let reply: () => ReturnType<typeof textTurn> = () => textTurn("已更新");
    faux.setResponses(Array.from({ length: 30 }, () => (ctx) => {
      transcripts.push(ctx);
      return reply();
    }));
    const f = await createHubFixture({
      prefix: "kulo-img-http-", models, modelId: "img-chat", enableLocalEnv: false, http: true,
      config: { envTokens: { "img-node": NTOK }, workerEnvIds: ["img-node"] },
    });
    const api = f.api!;
    const cid = SCTX.clientId;
    const P = "/api/capabilities/image";
    const pSt = async (p: string, b: unknown) => (await api.post(`${P}${p}`, b)).status;
    const dc = (u = "https://img-fix.example/v1") => ({
      name: "HTTP img", adapter: "openai-image", modelId: FLARE, baseUrl: u,
    });
    const waitSet = (n: number) =>
      waitFor(async () => ph >= n && !(await f.hub.settingsAssistant.getSnapshot()).live.busy);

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
    expect([d.status, d.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(await pSt("/draft", { clientId: cid, expectedRevision: 0, config: dc() })).toBe(409);
    for (const rev of [undefined, "1", -1]) {
      expect(await pSt("/draft/save", { clientId: cid, expectedRevision: rev, commandId: "x" }))
        .toBe(400);
    }
    expect(await pSt("/import", {
      clientId: cid, discoveryId: "d", commandId: "i", candidateIds: ["c", "c"],
    })).toBe(400);

    let ph = 0;
    reply = () => (++ph === 1
      ? toolTurn("kulo_capabilities_read", {})
      : ph === 2
        ? toolTurn("kulo_image_draft", {
          action: "update", config: JSON.stringify({ ...d.data.config, name: "Updated by Kulo" }),
        })
        : textTurn("已更新"));
    await f.hub.settingsAssistant.send("改名", SCTX, "upd-d");
    await waitSet(3);
    const ws1 = (await api.get<CapabilitiesWorkspaceSnapshot>(`/api/capabilities?clientId=${cid}`)).data;
    expect(ws1.imageSetup!.draft).toMatchObject({
      revision: d.data.revision + 1, config: { name: "Updated by Kulo" },
    });
    for (const tn of [
      "kulo_image_draft", "kulo_image_models_discover",
      "kulo_image_models_import", "kulo_image_routing", "web_fetch",
    ]) expect(JSON.stringify(transcripts)).toContain(tn);

    const sr = { clientId: cid, expectedRevision: ws1.imageSetup!.draft!.revision, commandId: "save-1" };
    const saved = await api.post<ImageDraftSaveResult>(`${P}/draft/save`, sr);
    expect(saved.data.capability).toMatchObject({ name: "Updated by Kulo", allowTaskGeneration: true });
    expect((await api.post<ImageDraftSaveResult>(`${P}/draft/save`, sr)).data).toEqual(saved.data);
    expect((await api.get<CapabilitiesWorkspaceSnapshot>("/api/capabilities?clientId=other")).data.inputs)
      .toEqual([]);
    expect(up.requests).toEqual([]);

    ph = 0;
    reply = () => (++ph === 1
      ? toolTurn("web_fetch", { url: "http://127.0.0.1:9/priv" })
      : textTurn("ok"));
    await f.hub.settingsAssistant.send("读说明", SCTX, "priv-doc");
    await waitSet(2);
    const tr = (transcripts as Array<{
      messages: Array<{ role: string; toolName?: string; isError?: boolean }>;
    }>).flatMap((t) => t.messages).find((m) => m.role === "toolResult" && m.toolName === "web_fetch");
    expect(tr?.isError).toBe(true);
    expect(JSON.stringify(tr)).toMatch(/公开|受限|私有|内网|本地|public|private/i);

    const cap = await f.hub.capabilities.configure({
      ...dc(baseUrl), adapter: "openai-image", commandId: "tc", allowTaskGeneration: false,
    });
    const inp = await f.hub.capabilities.requestInput(cap.id, "secret", cid);
    await f.hub.capabilities.submitInput(inp.id, cid, { secret: KEY });
    const before = (await f.hub.getTopicView("root")).messages;
    expect(await pSt(`/${cap.id}/check`, {})).toBe(200);
    expect(up.requests.filter((r) => r.pathname === "/v1/images/generations")).toEqual([]);
    const tReq = { clientId: cid, commandId: "g1", prompt: "A red circle" };
    const j1 = await api.post<MediaJob>(`${P}/${cap.id}/test`, tReq);
    expect((await api.post<MediaJob>(`${P}/${cap.id}/test`, tReq)).data.id).toBe(j1.data.id);
    await waitFor(async () =>
      (await f.hub.mediaJobs.list()).some((j) => j.id === j1.data.id && j.status === "completed" && !!j.deliveredAt),
    );
    expect((await f.hub.capabilities.snapshot()).capabilities.find((c) => c.id === cap.id)!.allowTaskGeneration)
      .toBe(false);
    expect((await f.hub.getTopicView("root")).messages).toEqual(before);
    await expect(f.hub.mediaJobs.create({
      operationId: "denied", capabilityId: cap.id, kind: "image", prompt: "x",
      source: await f.hub.mediaSource(Number(f.hub.rootConversation.id)),
    })).rejects.toMatchObject({ code: "media_task_generation_not_allowed" });

    const defJ = await api.post<MediaJob>(`${P}/${cap.id}/test`, { clientId: cid, commandId: "g2" });
    expect(defJ.data.prompt).toBe("画一只正在吃甜筒的猫");
    await waitFor(async () =>
      (await f.hub.mediaJobs.list()).some((j) => j.id === defJ.data.id && j.status === "completed"),
    );
    const gens = up.requests.filter((r) => r.pathname === "/v1/images/generations");
    expect(gens.map((r) => JSON.parse(r.text).prompt)).toEqual(["A red circle", "画一只正在吃甜筒的猫"]);
    expect(gens[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("image model isolation, contracts, adapters, payloads & errors", () => {
  const mCfg = (): KuloModelConfig => ({
    baseUrl: "https://img-m.example/v1", apiMode: "openai-completions",
    defaultProvider: "api-media", defaultModel: "vision-chat", thinkingLevel: "off",
    contextWindow: 100_000, gatewayDisabled: true,
    compaction: {
      enabled: false, reserveTokens: 10_000, keepRecentTokens: 20_000, backgroundTokens: 30_000,
    },
    customProviders: [{
      id: "api-media", name: "M", api: "openai-completions", baseUrl: "https://img-m.example/v1",
      models: [{ id: "vision-chat", modalities: ["text", "image"] }, { id: FLARE }, OUT_M],
    }],
  });
  const mkDoc = (): KuloDurableSettings => {
    const d = resolveHubConfig();
    return {
      initialized: true, rolesMigratedV2: true, rolesMigratedV3: true, globalRevision: 1,
      revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1, memory: 1 },
      presentation: d.presentation,
      executor: { maxConcurrentWorkers: 1, maxSubagentsPerTicket: 1, paused: false, watchdogMinutes: 0 },
      roles: {}, model: mCfg(), identity: { directory: "", directoryRevision: 1 },
      memory: d.memory, expression: null, snapshots: [],
    };
  };

  it("isolates non-chat models, protects same-origin keys, and migrates gateway & Vertex syncs", async () => {
    expect([
      isConversationModel({ id: "vision-chat", purpose: "chat", outputModalities: ["text"] }),
      isImageGenerationModel({ id: "image-understanding-chat" }),
      isImageGenerationModel(OUT_M),
    ]).toEqual([true, false, true]);
    for (const id of [
      "gpt-image-2.5-sunburst", `openai/${FLARE}`, BAN,
      "models/gemini-2.5-flash-image", "google/gemini-3-pro-image-preview",
    ]) expect(isImageGenerationModel({ id }), id).toBe(true);

    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-iso-") });
    const mIds = (p: string) => pm.models.getModels(p).map((m) => m.id);
    const keyOf = (u: string) => pm.resolveServiceApiKey("api-media", FLARE, u);
    pm.syncProviders(mCfg(), {});
    expect(mIds("api-media")).toEqual(["vision-chat"]);

    vi.stubGlobal("fetch", vi.fn(async () => jRes({
      data: [
        { id: "up-render", architecture: { input_modalities: ["text"], output_modalities: ["image"] } },
        { id: "up-chat", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
        { id: "gpt-image-2.6-sunburst" },
      ],
    })));
    await pm.credentials.modify("api-media", async () => ({
      type: "api_key", key: "k-m", env: { KULO_API_KEY_ORIGIN: "https://img-m.example" },
    }));
    const cat = await pm.discoverModels({ providerId: "api-media", api: "openai-completions" });
    expect(cat.models.find((m) => m.id === "up-render"))
      .toMatchObject({ purpose: "image", outputModalities: ["image"] });
    await pm.models.refresh({ providers: ["api-media"], force: true, allowNetwork: true });
    expect(mIds("api-media")).toEqual(["vision-chat", "up-chat"]);
    expect([await keyOf("https://img-m.example/v1"), await keyOf("https://other.example/v1")])
      .toEqual(["k-m", undefined]);
    await pm.credentials.modify("api-media", async () => ({
      type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000,
    }));
    expect(await keyOf("https://img-m.example/v1")).toBeUndefined();

    vi.stubGlobal("fetch", vi.fn(async () => jRes({
      models: [
        { name: `models/${BAN}`, supportedGenerationMethods: ["interactions"] },
        { name: "models/custom-photo", supportedGenerationMethods: ["generateImages"] },
        { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
      ],
    })));
    const gDisc = await pm.discoverModels({
      api: "google-generative-ai", baseUrl: "https://gem.example/v1beta",
    });
    expect(gDisc.models.map((m) => [m.id, m.purpose])).toEqual([[BAN, "image"], ["custom-photo", "image"]]);

    const doc = mkDoc();
    const role = { label: "W", whenToUse: "W", prompt: "W", provider: "api-media" };
    for (const id of [FLARE, "vendor-custom-render"]) {
      expect(() => applySettingsBlockUpdate(doc, "model", 1, { defaultModel: id })).toThrow(/图像/);
    }
    expect(() => applySettingsBlockUpdate(doc, "roles", 1, { w: { ...role, modelId: "vendor-custom-render" } }))
      .toThrow(/图像/);
    expect(() => applySettingsBlockUpdate(doc, "roles", 1, { w: { ...role, modelId: "vision-chat" } }))
      .not.toThrow();
    const rt = createModels();
    rt.setProvider(fauxProvider({ provider: "api-media", models: [{ id: "vision-chat" }, { id: FLARE }] }).provider);
    expect(withThinkingLevelModels(rt).getModel("api-media", FLARE)).toBeUndefined();
    expect(() => resolveModelThinkingSelection(rt, "api-media", "vendor-custom-render", "off", mCfg()))
      .toThrow(/图像/);

    const multi: CustomModelConfig[] = [
      { id: "chat-main", purpose: "chat" },
      { id: "gpt-4o-mini-tts", purpose: "tts", protocolAdapter: "openai-speech", voices: ["alloy"] },
      { id: "gpt-4o-transcribe", purpose: "asr", protocolAdapter: "openai-asr" },
      { id: "gpt-4o-realtime-preview", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
      { id: FLS, purpose: "image", protocolAdapter: "gemini-image" },
    ];
    const newProv = {
      id: "api-new", name: "N", api: "openai-completions" as const,
      baseUrl: "https://newapi.example.com/v1", models: multi,
    };
    pm.syncProviders({ ...mCfg(), defaultModel: "chat-main", customProviders: [newProv] }, {});
    expect(mIds("api-new")).toEqual(["chat-main"]);
    const d2 = mkDoc();
    d2.model.customProviders = [newProv];
    d2.model.defaultProvider = "api-new";
    for (const id of ["gpt-4o-mini-tts", "gpt-4o-transcribe", "gpt-4o-realtime-preview", FLS]) {
      expect(() => applySettingsBlockUpdate(structuredClone(d2), "model", 1, { defaultModel: id }))
        .toThrow(/不能设为默认对话|图像/);
    }

    const f = await openSetup();
    const caps = new KuloCapabilities({
      harness: f.harness,
      credentials: new FileCredentialStore(path.join(useTempDir("kulo-sync-"), "c.json")),
      resolveProviderApiKey: async (_p, u) =>
        u.includes("newapi.example.com") || u.includes("googleapis.com") ? "k-s" : undefined,
      envs: () => [], browser: async () => { throw new Error("unused"); },
    });
    await caps.syncProviderImageModels([newProv]);
    const sNew = await caps.snapshot();
    expect(sNew.connections[0]).toMatchObject({
      adapter: "gemini-image", baseUrl: "https://newapi.example.com/v1beta", hasCredential: true,
    });
    const gwF = vi.fn(async () => jRes({
      id: "ix", status: "completed",
      steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: PNG64 }] }],
    }));
    expect(await generateImage({
      job: mkJob({
        capabilityId: sNew.capabilities[0]!.id, connectionId: sNew.connections[0]!.id,
        adapter: "gemini-image", modelId: FLS, imageProfile: sNew.capabilities[0]!.imageProfile,
      }),
      connection: sNew.connections[0]!, apiKey: "k-s", inputs: [], fetcher: gwF as unknown as typeof fetch,
    })).toHaveLength(1);
    const [gwU, gwI] = gwF.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(String(gwU)).toBe("https://newapi.example.com/v1beta/interactions");
    expect(gwI.headers).toMatchObject({ "x-goog-api-key": "k-s", Authorization: "Bearer k-s" });

    const vProv = {
      id: "api-v", name: "V", preset: "google-vertex", api: "google-vertex" as const,
      baseUrl: VB, vertexProject: "demo-proj", vertexLocation: "global",
      models: [
        { id: "gemini-3.8-flash" },
        { id: BAN, purpose: "image" as const, protocolAdapter: "gemini-image" as const },
        { id: FLS, purpose: "image" as const, protocolAdapter: "gemini-image" as const },
      ],
    };
    const vd = mkDoc();
    applySettingsBlockUpdate(vd, "model", 1, {
      customProviders: [vProv], defaultProvider: "api-v", defaultModel: "gemini-3.8-flash",
    });
    expect(vd.model.customProviders![0]!.models[1]?.protocolAdapter).toBe("vertex-image");
    pm.syncProviders(vd.model, {});
    expect((await pm.getProviderCatalogItem("api-v")).models[2]).toMatchObject({
      protocolAdapter: "vertex-image", imageProfile: { maxReferences: 14, supportsEdit: true },
    });

    await caps.syncProviderImageModels([{ ...vProv, models: vProv.models.slice(1) }]);
    const banId = (await caps.snapshot()).capabilities.find((c) => c.modelId === BAN)!.id;
    await f.harness.commit(async (tx) => {
      const st = await tx.doc(KuloCapabilitiesDoc);
      delete st.capabilities[banId];
      st.dismissedModelCapabilities = { [banId]: "legacy-v1beta" };
      st.connections["old-v1beta"] = {
        id: "old-v1beta", name: "V", adapter: "gemini-image",
        baseUrl: `${VB}/v1beta`, origin: VB, credentialProviderId: "api-v", revision: 1,
      };
    }, CTX);
    await caps.syncProviderImageModels([{ ...vProv, models: vProv.models.slice(1) }]);
    const healed = await caps.snapshot();
    expect(healed.capabilities.some((c) => c.modelId === BAN)).toBe(true);
    expect(healed.connections.some((c) => c.id === "old-v1beta")).toBe(false);
  });

  it("enforces profiles, custom templates, OpenRouter/native adapters, payloads, and errors", async () => {
    expect(getImageModelProfile("gemini-image", BAN))
      .toMatchObject({ thinkingLevels: ["minimal", "medium", "high"], maxReferences: 14 });
    expect(getImageModelProfile("gemini-image", "gemini-3-pro-image")?.thinkingLevels).toEqual([]);
    const lite = getImageModelPreset("gemini-image", "gemini-3.1-flash-lite-image")!;
    expect(lite.defaults.size).toBe("1024px");
    expect(() => normP({ size: "4K" }, lite.profile, lite.adapter)).toThrow();
    expect(() => normP({ grounding: true }, lite.profile, lite.adapter)).toThrow();
    expect(getImageModelProfile("gemini-image", "gemini-2.5-flash-image")?.sizes).toEqual([]);
    const vBan = getImageModelPreset("vertex-image", `publishers/google/models/${BAN}`)!;
    expect(vBan).toMatchObject({ adapter: "vertex-image", baseUrl: `${VB}/v1`, modelId: BAN });
    expect(() => normP({ count: 2 }, vBan.profile, "vertex-image")).toThrow();
    expect([
      isOfficialVertexBaseUrl("https://aiplatform.us.rep.googleapis.com"),
      isOfficialVertexBaseUrl("https://aiplatform.eu.rep.googleapis.com/v1"),
      isOfficialVertexBaseUrl("https://aiplatform.googleapis.com.evil.example"),
      resolveVertexImageBaseUrl(VB, { vertexProject: "demo-proj", vertexLocation: "global" }),
      resolveVertexImageBaseUrl(`${VB}/v1beta`), resolveVertexImageBaseUrl(`${VB}/v1beta1`),
      cleanGoogleImageModelId(`publishers/google/models/${BAN}`),
    ]).toEqual([true, true, false, VP, `${VB}/v1`, `${VB}/v1beta1`, BAN]);

    const o15 = getImageModelProfile("openai-image", "gpt-image-1.5")!;
    const o26 = getImageModelProfile("openai-image", FLARE)!;
    expect(() => normP({ size: "1536x864" }, o15, "openai-image")).toThrow();
    expect(normP({ size: "1536x864" }, o26, "openai-image").size).toBe("1536x864");
    for (const bad of [
      { size: "00x00" }, { format: "gif", outputCompression: 80 },
      { format: "svg", count: 2 }, { format: "jpeg", background: "transparent" },
    ] as const) expect(() => normP(bad, o26, "openai-image")).toThrow();
    expect(normP({ format: "gif", frameCount: 9, frameDurationMs: 200 }, o26, "openai-image"))
      .toMatchObject({ frameCount: 9, frameDurationMs: 200 });
    expect(getImageModelProfile("openai-image", "gpt-image-future")).toBeUndefined();

    const cust: CustomImageAdapter = {
      auth: { type: "bearer" }, generate: { path: "gen", body: { prompt: "{{prompt}}" } },
      response: { imagesPath: "data", base64Path: "enc" },
    };
    const valC = (ex: Partial<CustomImageAdapter>) => validateCustomImageAdapter({ ...cust, ...ex });
    expect(valC({})).toEqual(cust);
    for (const p of ["https://e.test", "//e.test", "../gen", "%2e%2e/gen", "gen?api_key=s"]) {
      expect(() => valC({ generate: { ...cust.generate, path: p } })).toThrow();
    }
    expect(() => valC({ generate: { ...cust.generate, body: { prompt: "{{process.env.SECRET}}" } } }))
      .toThrow();
    expect(() => valC({ response: { imagesPath: "__proto__.data", base64Path: "enc" } })).toThrow();
    const refT = { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } };
    expect(valC({ referenceTemplate: refT }).referenceTemplate).toBeDefined();
    for (const r of [
      "{{parameters.custom.private}}", "{{reference.__proto__}}", JSON.parse('{"__proto__":"x"}'),
    ]) expect(() => valC({ referenceTemplate: r })).toThrow();

    const rProv = () => mkP("saved", { baseUrl: OR });
    const dAd = (p: ProviderCatalogItem, ms: ProviderModelItem[], fetch: typeof globalThis.fetch) =>
      discoverImageProviderAdapters(p, ms, { fetch });
    const en = (values: string[]) => ({ type: "enum", values });
    const rg = (min: number, max: number) => ({ type: "range", min, max });
    const defSup = {
      output_format: en(["png", "jpeg"]), aspect_ratio: en(["auto", "16:9"]),
      resolution: en(["1K", "2K"]), quality: en(["auto", "high"]),
      background: en(["auto", "opaque", "transparent"]),
      n: rg(1, 2), input_references: rg(0, 3), seed: { type: "boolean" },
    };
    const entry = (id = "v/fresh", sup: Record<string, unknown> = defSup) => ({
      id, name: "F",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
      supported_parameters: sup,
    });
    const fOr = vi.fn(async () => jRes({ data: [entry()] }));
    const orRes = await dAd(rProv(), [mkM("vision-chat")], fOr);
    const [orU, orI] = fOr.mock.calls[0]! as unknown as [string, RequestInit];
    const orH = new Headers(orI.headers);
    expect([orU, orI.redirect, orH.get("authorization"), orH.get("cookie")])
      .toEqual([`${OR}/images/models`, "error", null, null]);
    const fm = orRes.models[0]!;
    expect(fm).toMatchObject({ adapter: "custom-image", maxOutputs: 2 });
    expect(fm.needsConfiguration).toBeUndefined();

    const conn: MediaConnectionView = {
      id: "rc", name: "R", adapter: "custom-image", baseUrl: OR,
      origin: "https://openrouter.ai", hasCredential: true, revision: 1,
      customAdapter: fm.customAdapter,
    };
    const fGen = vi.fn(async () => jRes({ data: [{ b64_json: PNG64, media_type: "image/png" }] }));
    const cRes = await customImageRequest({
      job: mkJob({
        modelId: fm.model.id, prompt: "Repaint", inputAssetIds: ["a", "b"],
        parameters: { ...fm.defaults, custom: { seed: 42 } }, imageProfile: fm.imageProfile,
      }),
      connection: conn, apiKey: "k-r", fetcher: fGen,
      inputs: ["a", "b"].map((id) => ({ id, name: `${id}.png`, mimeType: "image/png", bytes: PNG })),
    });
    expect(cRes).toMatchObject({ status: "completed", outputs: [{ mimeType: "image/png", bytes: PNG }] });
    const gBody = JSON.parse((fGen.mock.calls[0] as unknown as [URL, RequestInit])[1].body as string);
    expect(gBody).toMatchObject({
      seed: 42,
      input_references: [0, 1].map(() => ({
        type: "image_url", image_url: { url: `data:image/png;base64,${PNG64}` },
      })),
    });

    const capE = entry(`openai/${FLARE}`, {
      output_format: en(["png", "gif"]), input_references: rg(0, 99), n: rg(1, 10),
    });
    expect((await dAd(rProv(), [], async () => jRes({ data: [capE] }))).models[0]).toMatchObject({
      maxOutputs: 8,
      imageProfile: { maxReferences: 16, supportsTransparency: false, supportsComplexity: false },
    });
    const filt = await dAd(rProv(), [], async () => jRes({
      data: [
        entry("u/def", {}),
        entry("v/edit", { ...defSup, input_references: rg(1, 8) }),
        entry(`google/${BAN}`, { resolution: en(["1K"]), input_references: rg(0, 14) }),
        { ...entry("chat"), architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        entry("v/bad?s=1"),
      ],
    }));
    expect(filt.models.map((m) => m.model.id)).toEqual(["u/def", "v/edit", `google/${BAN}`]);
    expect(filt.models[1]!.configurationReason).toContain("参考图");
    expect(filt.models[2]!.configurationReason).toContain("输出格式");

    const noF = vi.fn();
    for (const [u, api, id, want] of [
      [OAI, "openai-responses", "gpt-image-2.5-flare", "openai-image"],
      [GEM, "google-generative-ai", BAN, "gemini-image"],
      [VP, "google-vertex", BAN, "vertex-image"],
      [`${VB}/v1`, "google-vertex", FLS, "vertex-image"],
    ] as const) {
      expect(await dAd(mkP("p", { baseUrl: u, api: undefined, builtin: true }), [mkM(id, { api })], noF))
        .toMatchObject({ source: "native-image-api", models: [expect.objectContaining({ adapter: want })] });
    }
    for (const badU of [
      "https://gw.example/v1", "https://openrouter.ai.evil.example/api/v1",
      "https://aiplatform.googleapis.com.evil.example/v1", `${OR}?t=1`, "https://openrouter.ai/other",
    ]) {
      const r = await dAd(mkP("openrouter", { baseUrl: badU, preset: "openrouter" }), [mkM(FLARE)], noF);
      expect([r.source, r.models[0]?.needsConfiguration, r.models[0]?.customAdapter])
        .toEqual(["configuration-required", true, undefined]);
    }
    expect((await dAd(mkP("p", { baseUrl: OR, authType: "oauth" }), [mkM(FLARE)], noF))
      .models[0]?.needsConfiguration).toBe(true);
    expect(noF).not.toHaveBeenCalled();
    for (const res of [new Response("no", { status: 403 }), jRes({ data: [] }), new Response("bad")]) {
      const d = await dAd(rProv(), [mkM(FLARE)], async () => res);
      if (d.error) expect(d.models[0]?.needsConfiguration).toBe(true);
      else expect(d.models).toEqual([]);
    }
    const pSafe = entry("v/safe", {
      ...defSup,
      ...JSON.parse(
        '{"authorization":{"type":"enum","values":["s"]},' +
        '"__proto__":{"type":"enum","values":["b"]},' +
        '"guidance":{"type":"range","min":1,"max":20}}',
      ),
    });
    const psR = await dAd(rProv(), [], async () => jRes({ data: [pSafe] }));
    expect(psR.models[0]!.imageProfile.parameters!.map((p) => p.key)).toEqual(["seed", "guidance"]);
    const bigR = await dAd(rProv(), [], async () => new Response(" ".repeat((2 << 20) + 1)));
    expect(bigR.error).toBeDefined();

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
      const bd = k === "VP8 "
        ? Buffer.from("1111119d012a111111111111111111", "hex")
        : k === "VP8L" ? Buffer.from("2f00000000aabb", "hex") : Buffer.alloc(10);
      const p = Buffer.alloc(12 + bd.length + (odd && bd.length % 2 ? 1 : 0));
      p.write(`WEBP${k}`, 0);
      p.writeUInt32LE(bd.length, 8);
      bd.copy(p, 12);
      const r = Buffer.alloc(8 + p.length);
      r.write("RIFF", 0);
      r.writeUInt32LE(12 + bd.length, 4);
      p.copy(r, 8);
      return r.toString("base64");
    };

    expect(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]
      .every((m) => VISION_IMAGE_MIMES.has(m))).toBe(true);
    expect(["image/svg+xml", "image/heic", "image/bmp"]
      .some((m) => VISION_IMAGE_MIMES.has(m))).toBe(false);
    const p = mkPng();
    const j = mkJpg();
    const g89 = mkGif("89a", 10, 20, [0]);
    const wl = mkW("VP8L", true);
    for (const s of [
      p, mkPng(16, 16, [0, 0, 0, 0]), j, mkJpg([0, 0]),
      mkGif("87a"), g89, mkW("VP8 ", true), wl, mkW("VP8X"),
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
    const wTail = Buffer.concat([Buffer.from(mkW("VP8X"), "base64"), Buffer.from([1, 2, 3])])
      .toString("base64");
    for (const [b, m] of [
      [mkPng(0, 8), "image/png"], [mkGif("89a", 0, 4), "image/gif"], [noIend, "image/png"],
      [mkPng(8, 8, [0x73, 0x6b]), "image/png"], [mkJpg([0x41]), "image/jpeg"],
      [mkGif("89a", 4, 4, [0x41]), "image/gif"], [wTail, "image/webp"], [p, "image/svg+xml"],
      [`${p.slice(0, 20)}!${p.slice(21)}`, "image/png"], [p.slice(0, -1), "image/png"],
      [over, "image/png"],
    ] as const) expect(isImgBin(b, m)).toBe(false);
    expect(isImgUrl(`data:image/svg+xml;base64,${p}`)).toBe(false);
    expect(isImgUrl("data:image/png;base64,[消息过长，敏感内容已隐藏]")).toBe(false);

    const url = `data:image/png;base64,${p}`;
    for (const [o, k, v, want] of [
      [{ type: "image", mimeType: "image/png", data: p }, "data", p, true],
      [{ type: "base64", media_type: "image/png", data: p }, "data", p, true],
      [{ type: "image", mime_type: "image/png", data: p }, "data", p, true],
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
      detail: '400 {"error":{"message":"Invalid value: \'data:image/png;base64,' +
        '[消息过长，敏感内容已隐藏]\'. Expected a base64-encoded image","code":"invalid_value"}}',
    });
    expect(t55).toMatchObject({
      kind: "image_payload_invalid", statusCode: 400, suggestModelSettings: false, retryable: true,
    });
    expect([t55.hint.includes("无需切换模型"), t55.hint.includes("模型设置")]).toEqual([true, false]);
    for (const d of [
      '400 {"error":{"message":"Invalid base64 image_url."}}', "400 Image exceeds 5 MB maximum",
      "400 invalid image input: could not decode", "400 Unsupported image format: image/bmp",
      "413 Image is too large", "400 Error while downloading image_url", "422 Invalid image provided",
    ]) expect(kErr(d)).toMatchObject({ kind: "image_payload_invalid", suggestModelSettings: false });
    expect(kErr("400 Invalid value for temperature: 3.5").kind).toBe("unknown");
    expect(kErr("400 max_tokens exceeds maximum of 8192").kind).toBe("unknown");
    expect(kErr("400 vision pipeline temporary failure").kind).not.toBe("multimodal_unsupported");
    expect(kErr("400 multimodal request missing required field messages").kind)
      .not.toBe("multimodal_unsupported");
    for (const d of [
      "400 This model does not support image input.",
      "400 image_url is only supported by certain models.",
      "400 vision is not supported for this model",
      "400 No endpoints found that support image input",
      "400 unknown variant `image_url`, expected `text`",
      "400 当前模型不支持图片理解",
    ]) expect(kErr(d)).toMatchObject({ kind: "multimodal_unsupported", suggestModelSettings: true });
    setLanguage("en");
    expect(describeLocalizedKuloError({
      reason: "model_error", detail: "400 Invalid base64 image_url",
    })).toMatchObject({
      kind: "image_payload_invalid", title: "Invalid or oversized image payload",
      suggestModelSettings: false,
    });
    expect(describeLocalizedKuloError({
      reason: "model_error", detail: "400 This model does not support image input.",
    })).toMatchObject({
      kind: "multimodal_unsupported", title: "This model does not support images",
      suggestModelSettings: true,
    });
  });
});
