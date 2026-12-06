import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildVertexModelBaseUrl, isOfficialVertexBaseUrl, normalizeVertexConfig, VertexConfigError } from "@kulo/protocol";
import { startKuloHubServer } from "@kulo/hub";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { probeOpenAICompatibleGateway } from "../packages/hub/src/models.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { applySettingsBlockUpdate, hydrateSettingsFromConfig, rollbackSettingsToSnapshot, toPublicSettingsView } from "../packages/hub/src/settings.js";
import { makeApiKeyCred, makeOAuthCred } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { autoCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";
import { vertexPublicCatalogDocuments } from "./helpers/vertex-public-catalog.js";

const VTX = "google-vertex" as const;
const GW = "kulo-gateway";
const OD = "official-documentation";
const HOST = "aiplatform.googleapis.com";
const OFF = `https://${HOST}`;
const DOCS = "https://docs.cloud.google.com";
const DOC_URL = `${DOCS}/gemini-enterprise-agent-platform/models/model-versions?hl=en`;
const PROJ = { vertexProject: "kulo-proj", vertexLocation: "global" };
const NP = { vertexProject: "123456789012", vertexLocation: "us-central1" };
const P_PATH = "/v1/projects/kulo-proj/locations/global";
const MODEL = "gemini-2.5-pro";
const PUB = `/publishers/google/models/${MODEL}`;
const PUB_LIST = "/v1beta1/publishers/google/models?listAllVersions=true&view=PUBLISHER_MODEL_VIEW_FULL&pageSize=100";
const PID = "api-vp";
const REAL_FETCH = globalThis.fetch;
const probe = probeOpenAICompatibleGateway;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);

const vCfg = (baseUrl = OFF, gw = false, proj = true, ids = [MODEL], def = ids[0]!): KuloModelConfig => {
  const p = proj ? PROJ : {};
  const models = ids.map((id) => ({ id, reasoning: false }));
  const custom = { id: PID, name: "V", preset: VTX, api: VTX, baseUrl, ...p, models };
  return {
    ...resolveHubConfig().model, baseUrl, apiMode: VTX, apiKey: "gw-k",
    defaultProvider: gw ? GW : PID, defaultModel: def, thinkingLevel: "off",
    contextWindow: 100_000, ...(gw ? p : {}), gatewayDisabled: !gw, gatewayModels: models,
    customProviders: gw ? [] : [custom],
  };
};

const mkMgr = (model?: KuloModelConfig) => {
  const m = new KuloProviderManager({ stateDir: useTempDir("kulo-v-") });
  if (model) m.syncProviders(model, {});
  return m;
};

function stubDocs(opts: { ids?: string[], status?: number, ct?: string, body?: string } = {}) {
  const docs = vertexPublicCatalogDocuments(opts.ids ?? ["gemini-pub"], ["gemini-prev"]);
  const fn = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    if (u.hostname === "127.0.0.1") return REAL_FETCH(input, init);
    eq([u.origin, u.search], [DOCS, "?hl=en"]);
    const h = new Headers(init?.headers);
    expect(h.has("x-goog-api-key") || h.has("Authorization") || h.has("x-goog-user-project")).toBe(false);
    if (opts.status || opts.body !== undefined) {
      return new Response(opts.body ?? "down", { status: opts.status ?? 200, headers: { "Content-Type": opts.ct ?? "text/html" } });
    }
    return new Response(docs.get(u.pathname)!, { headers: { "Content-Type": "text/html" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function mockVertex(initStatus = 200) {
  let status = initStatus;
  const calls: Array<{ method: string, url: string, key?: string, auth?: string, body?: unknown }> = [];
  const ok = {
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
  const srv = await createMockHttpServer((req) => {
    const k = req.headers["x-goog-api-key"];
    calls.push({
      method: req.method, url: req.url.pathname + req.url.search,
      key: typeof k === "string" ? k : undefined, auth: req.headers.authorization,
      ...(req.text ? { body: req.json() } : {}),
    });
    if (req.method === "GET") return { publisherModels: [{ name: `publishers/google/models/${MODEL}` }] };
    if (req.pathname.includes(":streamGenerateContent") && status === 200) {
      return { status: 200, headers: { "Content-Type": "text/event-stream" }, body: `data: ${JSON.stringify(ok)}\n\n` };
    }
    return { status, body: status === 200 ? ok : { error: { code: status, message: "invalid" } } };
  });
  return {
    origin: srv.origin, calls,
    posts: () => calls.filter((c) => c.method === "POST"),
    reset: (s = 200) => {
      status = s;
      calls.length = 0;
    },
  };
}

const disc = (m: KuloProviderManager, r: Record<string, unknown>) => m.discoverModels({ api: VTX, ...r });
const gen = (m: KuloProviderManager, model: ReturnType<KuloProviderManager["models"]["getModel"]>) =>
  m.models.completeSimple(model!, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { signal: AbortSignal.timeout(2_000) });

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  const ks = ["KULO_API_KEY", "OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  stubEnv(Object.fromEntries(ks.flatMap((k) => [[k, ""], [k.toLowerCase(), ""]])));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Vertex config, URL allowlist, and settings lifecycle", () => {
  it("validates URLs, normalizes projects, builds routes, and handles settings rollback/strip", () => {
    for (const u of [OFF, `${OFF}${P_PATH}`, `https://us-central1-${HOST}/v1`, `https://asia-southeast1-${HOST}`]) {
      expect(isOfficialVertexBaseUrl(u), u).toBe(true);
    }
    for (const u of [`http://${HOST}`, `${OFF}:8443`, `${OFF}.evil`, `https://u@${HOST}`, `${OFF}?k=1`, `${OFF}#f`, "bad"]) {
      expect(isOfficialVertexBaseUrl(u), u).toBe(false);
    }
    for (const [inp, out] of [
      [{}, undefined], [{ vertexProject: " ", vertexLocation: "" }, undefined],
      [{ vertexProject: " kulo-proj ", vertexLocation: " global " }, PROJ], [NP, NP],
    ] as const) eq(normalizeVertexConfig(inp), out);

    eq(buildVertexModelBaseUrl(OFF, {}), OFF);
    for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/us-central1"]) {
      eq(buildVertexModelBaseUrl(`${OFF}${s}`, PROJ), `${OFF}${P_PATH}`);
    }
    const badCfg: Array<[unknown, unknown]> = [
      ["kulo-proj", undefined],
      ...[undefined, "", null, 123456789012, "../p", "p/locations/global", "p%2fb", "p?k=1", "Bad Proj"].map((p): [unknown, unknown] => [p, "global"]),
      ...["../g", "g?k=1", "us--c1"].map((l): [unknown, unknown] => ["kulo-proj", l]),
    ];
    for (const [vertexProject, vertexLocation] of badCfg) {
      expect(() => normalizeVertexConfig({ vertexProject, vertexLocation })).toThrow(VertexConfigError);
    }

    const model = { ...vCfg(), ...PROJ };
    const resolved = resolveHubConfig({ stateDir: useTempDir("kulo-vc-"), model });
    match(resolved.model, { ...PROJ, customProviders: [PROJ] });
    const doc = KuloSettingsDoc.definition.initial();
    hydrateSettingsFromConfig(doc, resolved);
    match(toPublicSettingsView(doc, "/tmp/id").blocks.model.value, { ...PROJ, customProviders: [PROJ] });
    applySettingsBlockUpdate(doc, "model", 1, { vertexProject: "new-proj", vertexLocation: "us-central1" });
    eq(doc.model.apiKey, "gw-k");
    const rel = structuredClone(doc);
    hydrateSettingsFromConfig(rel, resolved);
    eq(rel.model.vertexProject, "new-proj");
    rollbackSettingsToSnapshot(rel, rel.globalRevision, rel.globalRevision);
    match(rel.model, PROJ);
    const snap = JSON.stringify(rel);
    expect(() => applySettingsBlockUpdate(rel, "model", rel.revisions.model, { apiMode: VTX, vertexProject: "only", vertexLocation: "" })).toThrow();
    eq(JSON.stringify(rel), snap);
    applySettingsBlockUpdate(rel, "model", rel.revisions.model, {
      apiMode: "openai-responses", vertexProject: "", vertexLocation: "",
      customProviders: [{ ...model.customProviders[0]!, api: "openai-responses" }],
    });
    for (const o of [rel.model, rel.model.customProviders![0]]) {
      expect(o).not.toHaveProperty("vertexProject");
      expect(o).not.toHaveProperty("vertexLocation");
    }
  });
});

describe("Vertex public directory, routing, probes, and Hub HTTP routes", () => {
  it("discovers public docs anonymously, preserves creds/models, classifies errors, and locks origin", async () => {
    const oauth = makeOAuthCred("a", "r", Date.now() + 60_000);
    let mgr!: KuloProviderManager;
    for (const gw of [false, true]) {
      const fn = stubDocs({ ids: ["gemini-pub"] });
      const m = mkMgr(vCfg(OFF, gw, false, ["g-manual"], "g-manual"));
      const id = gw ? GW : PID;
      if (!gw) {
        mgr = m;
        match(await m.refreshProvider(id), { authenticated: false, modelCatalogSource: OD, configuredModels: [{ id: "g-manual" }] });
      }
      await m.credentials.modify(id, async () => makeApiKeyCred("saved", { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" }));
      const readSpy = vi.spyOn(m.credentials, "read");
      const r = await disc(m, { providerId: id, apiKey: "draft", vertexProject: "bad/p" });
      match(r, { ok: true, source: OD, sourceUrl: DOC_URL });
      eq([r.models.every((x) => x.api === VTX), r.models.map((x) => x.id), readSpy.mock.calls.length, fn.mock.calls.length], [
        true, ["gemini-pub", "gemini-prev"], 0, gw ? 3 : 6,
      ]);
      if (!gw) {
        await m.credentials.modify("openai-codex", async () => oauth);
        m.syncProviders(vCfg(OFF, false, false, ["g-manual"], MODEL), {});
        await m.setApiKey(PID, "new-k");
        await m.refreshProvider(PID);
        match(await m.credentials.read(PID), { key: "new-k", env: { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" } });
        eq([await m.credentials.read("openai-codex"), (await m.models.getAuth(PID))?.auth.apiKey], [oauth, "new-k"]);
        eq(m.models.getModels(PID).map((x) => x.id), expect.arrayContaining(["g-manual", MODEL, "gemini-pub"]));
      }
    }

    for (const [opts, token, checkRefresh] of [
      [{ status: 401 }, "HTTP 401", true],
      [{ status: 503 }, "HTTP 503", true],
      [{ ct: "text/plain", body: "txt" }, "HTML", false],
    ] as const) {
      stubDocs(opts);
      const fail = await disc(mgr, { baseUrl: OFF, apiKey: "k", ...PROJ });
      match(fail, { ok: false, models: [] });
      expect(fail.error).toContain(token);
      expect(fail.error).not.toMatch(/认证|API Key|权限|密钥/);
      if (checkRefresh) {
        expect(fail.error).toContain("官方模型文档");
        await expect(mgr.refreshProvider(PID)).rejects.toThrow("官方模型文档");
      }
    }

    vi.unstubAllGlobals();
    const [ep, other] = [await mockVertex(), await mockVertex()];
    mgr.syncProviders(vCfg(ep.origin, false, false), {});
    await mgr.credentials.modify(PID, async () => makeApiKeyCred("3p-k", { KULO_API_KEY_ORIGIN: ep.origin }));
    eq([(await disc(mgr, { providerId: PID })).ok, ep.calls.at(-1)?.key], [true, "3p-k"]);
    await disc(mgr, { providerId: PID, baseUrl: other.origin });
    expect(other.calls.at(-1)?.key).toBeUndefined();
  });

  it("probes & streams Express/project Vertex, origin-locks keys, and validates Hub HTTP routes", async () => {
    const [ep, other] = [await mockVertex(), await mockVertex()];
    const pingBody = { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } };
    for (const s of ["", "/v1", "/v1beta1"]) {
      ep.reset(200);
      eq((await probe(vCfg(ep.origin + s, false, false), { apiKey: "vk" })).ok, true);
      eq(ep.calls, [{ method: "POST", url: `${s || "/v1"}${PUB}:generateContent`, key: "vk", auth: undefined, body: pingBody }]);
    }
    ep.reset(200);
    const mgr = mkMgr(vCfg(ep.origin, false, false));
    await mgr.setApiKey(PID, "vk");
    const out = await gen(mgr, mgr.models.getModel(PID, MODEL));
    eq(out.stopReason, "stop");
    expect(out.content).toContainEqual({ type: "text", text: "ok" });
    eq(ep.posts(), [oc({ url: `/v1${PUB}:streamGenerateContent?alt=sse`, key: "vk", auth: undefined })]);

    ep.reset(403);
    const bad = await probe(vCfg(ep.origin, false, false), { apiKey: "bad" });
    eq([bad.ok, Boolean(bad.rawDetail?.includes("403")), ep.calls.length], [false, true, 1]);
    ep.reset(401);
    stubEnv({ KULO_API_KEY: "env-k", OPENAI_API_KEY: "oa-env" });
    match(await probe(vCfg(OFF, false, false), { baseUrl: ep.origin }), { ok: false, title: "需要重新输入接口密钥" });
    expect(ep.calls[0]?.key ?? ep.calls[0]?.auth).toBeUndefined();

    ep.reset(200);
    eq((await probe(vCfg(ep.origin), { model: MODEL }, undefined, { api: VTX, baseUrl: ep.origin, model: MODEL, ...PROJ })).ok, true);
    match(ep.calls[0], { url: `${P_PATH}${PUB}:generateContent`, key: undefined });

    for (const gw of [false, true]) {
      ep.reset(200);
      const init = { ...vCfg(ep.origin, gw), apiKey: undefined };
      const m = mkMgr(init);
      const id = gw ? GW : PID;
      await m.setApiKey(id, "vk");
      const oldM = m.models.getModel(id, MODEL)!;
      eq(oldM.baseUrl, `${ep.origin}${P_PATH}`);
      const patch = (b: KuloModelConfig, p: Record<string, unknown>) =>
        (gw ? { ...b, ...p } : { ...b, customProviders: [{ ...b.customProviders[0]!, ...p }] });
      const next = patch(init, NP);
      m.syncProviders(next, {});
      eq([(await m.models.getAuth(id))?.auth.apiKey, (await gen(m, oldM)).stopReason], ["vk", "stop"]);
      eq(ep.posts(), [oc({ url: `/v1/projects/123456789012/locations/us-central1${PUB}:streamGenerateContent?alt=sse`, key: "vk" })]);
      for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/global"]) {
        await disc(m, { providerId: id, baseUrl: `${ep.origin}${s}`, ...NP });
      }
      expect(ep.calls.filter((c) => c.method === "GET").every((c) => c.url === PUB_LIST && !c.auth)).toBe(true);
      m.syncProviders(patch(next, { baseUrl: other.origin }), {});
      expect((await m.resolveProbeApiKey(id, other.origin)) ?? (await m.models.getAuth(id))).toBeUndefined();
    }

    ep.reset(200);
    const pubId = "api-vpub";
    const base = vCfg(ep.origin);
    const hub = await openTestHub({
      config: {
        stateDir: useTempDir("kulo-vh-"), enableLocalEnv: false, authToken: HUB_TEST_ADMIN_TOKEN,
        memory: { ...resolveHubConfig().memory, enabled: false },
        model: { ...base, apiKey: "", customProviders: [...base.customProviders, { id: pubId, name: "Pub", preset: VTX, api: VTX, baseUrl: OFF, models: [{ id: MODEL }] }] },
      },
    });
    const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    autoCleanup(async () => {
      try {
        await srv.close();
      } finally {
        await hub.close();
      }
    });
    const api = createHubApiClient(srv.url, HUB_TEST_ADMIN_TOKEN);
    const post = (p: string, b?: unknown) => api.post<Record<string, any>>(p, b);

    const fn = stubDocs({ ids: ["gemini-http"] });
    const pub = await post("/api/providers/discover-models", { providerId: pubId, api: VTX, vertexProject: "bad/p" });
    match(pub.data, { ok: true, source: OD, sourceUrl: DOC_URL });
    const ms = pub.data.models as Array<{ id: string, api: string }>;
    eq([pub.status, ms.map((m) => m.id), ms.every((m) => m.api === VTX), fn.mock.calls.filter(([u]) => String(u).includes("docs.cloud")).length], [
      200, ["gemini-http", "gemini-prev"], true, 3,
    ]);
    eq([(await post(`/api/providers/${pubId}/vertex-catalog-auth`)).status, (await api.del(`/api/providers/${pubId}/vertex-catalog-auth`)).status], [404, 404]);

    vi.unstubAllGlobals();
    await hub.setProviderApiKey(PID, "saved-vk");
    eq((await post("/api/providers/discover-models", { providerId: PID, api: VTX, ...PROJ })).data.models.map((m: { id: string }) => m.id), [MODEL]);
    eq((await post("/api/providers/discover-models", { api: VTX, baseUrl: ep.origin, vertexProject: "kulo-proj" })).status, 400);
    const pRes = await post("/api/model/probe", { providerId: PID, model: MODEL, vertexProject: "proj-2", vertexLocation: "us-central1" });
    eq([pRes.status, pRes.data.ok], [200, true]);
    match(ep.posts().at(-1), { url: `/v1/projects/proj-2/locations/us-central1${PUB}:generateContent`, key: "saved-vk" });
    eq((await post("/api/model/probe", { providerId: PID, model: MODEL, vertexProject: "../bad", vertexLocation: "global" })).status, 400);
  });
});
