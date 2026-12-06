import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildVertexModelBaseUrl, isOfficialVertexBaseUrl, normalizeVertexConfig, VertexConfigError,
} from "@kulo/protocol";
import {
  KuloProviderManager, KuloSettingsDoc, probeOpenAICompatibleGateway,
  resolveHubConfig, startKuloHubServer, type KuloModelConfig,
} from "@kulo/hub";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView,
} from "../packages/hub/src/settings.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";
import { vertexPublicCatalogDocuments } from "./helpers/vertex-public-catalog.js";

const HOST = "aiplatform.googleapis.com";
const OFF = `https://${HOST}`;
const DOCS = "https://docs.cloud.google.com";
const DOC_URL = `${DOCS}/gemini-enterprise-agent-platform/models/model-versions?hl=en`;
const PROJ = { vertexProject: "kulo-proj", vertexLocation: "global" };
const P_PATH = "/v1/projects/kulo-proj/locations/global";
const MODEL = "gemini-2.5-pro";
const PUB = `/publishers/google/models/${MODEL}`;
const PUB_LIST = "/v1beta1/publishers/google/models?listAllVersions=true&view=PUBLISHER_MODEL_VIEW_FULL&pageSize=100";
const PID = "api-vp";
const REAL_FETCH = globalThis.fetch;
const probe = probeOpenAICompatibleGateway;

const vCfg = (baseUrl = OFF, gw = false, proj = true, ids = [MODEL], def = ids[0]!): KuloModelConfig => {
  const p = proj ? PROJ : {};
  const models = ids.map((id) => ({ id, reasoning: false }));
  const custom = { id: PID, name: "V", preset: "google-vertex", api: "google-vertex" as const, baseUrl, ...p, models };
  return {
    ...resolveHubConfig().model, baseUrl, apiMode: "google-vertex", apiKey: "gw-k",
    defaultProvider: gw ? "kulo-gateway" : PID, defaultModel: def, thinkingLevel: "off",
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
    expect(u.origin === DOCS && u.search === "?hl=en").toBe(true);
    const h = new Headers(init?.headers);
    expect(h.has("x-goog-api-key") || h.has("Authorization") || h.has("x-goog-user-project")).toBe(false);
    if (opts.status || opts.body !== undefined) {
      return new Response(opts.body ?? "down", {
        status: opts.status ?? 200, headers: { "Content-Type": opts.ct ?? "text/html" },
      });
    }
    return new Response(docs.get(u.pathname)!, { headers: { "Content-Type": "text/html" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function mockVertex(initStatus = 200) {
  let status = initStatus;
  type Call = { method: string, url: string, key?: string, auth?: string, body?: unknown };
  const calls: Call[] = [];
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
    reset: (s = 200) => {
      status = s;
      calls.length = 0;
    },
  };
}

const disc = (m: KuloProviderManager, r: Record<string, unknown>) =>
  m.discoverModels({ api: "google-vertex", ...r });
const gen = (m: KuloProviderManager, model: ReturnType<KuloProviderManager["models"]["getModel"]>) =>
  m.models.completeSimple(
    model!, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
    { signal: AbortSignal.timeout(2_000) },
  );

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
    const goodUrls = [OFF, `${OFF}${P_PATH}`, `https://us-central1-${HOST}/v1`, `https://asia-southeast1-${HOST}`];
    for (const u of goodUrls) expect(isOfficialVertexBaseUrl(u), u).toBe(true);
    const badUrls = [`http://${HOST}`, `${OFF}:8443`, `${OFF}.evil`, `https://u@${HOST}`, `${OFF}?k=1`, `${OFF}#f`, "bad"];
    for (const u of badUrls) expect(isOfficialVertexBaseUrl(u), u).toBe(false);

    expect(normalizeVertexConfig({})).toBeUndefined();
    expect(normalizeVertexConfig({ vertexProject: " ", vertexLocation: "" })).toBeUndefined();
    expect(normalizeVertexConfig({ vertexProject: " kulo-proj ", vertexLocation: " global " })).toEqual(PROJ);
    expect(normalizeVertexConfig({ vertexProject: "123456789012", vertexLocation: "us-central1" }))
      .toEqual({ vertexProject: "123456789012", vertexLocation: "us-central1" });

    expect(buildVertexModelBaseUrl(OFF, {})).toBe(OFF);
    for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/us-central1"]) {
      expect(buildVertexModelBaseUrl(`${OFF}${s}`, PROJ)).toBe(`${OFF}${P_PATH}`);
    }
    const badCfg: Array<[unknown, unknown]> = [
      ["kulo-proj", undefined], [undefined, "global"], ["", "global"], [null, "global"],
      [123456789012, "global"], ["../p", "global"], ["p/locations/global", "global"],
      ["p%2fb", "global"], ["p?k=1", "global"], ["Bad Proj", "global"],
      ["kulo-proj", "../g"], ["kulo-proj", "g?k=1"], ["kulo-proj", "us--c1"],
    ];
    for (const [vertexProject, vertexLocation] of badCfg) {
      expect(() => normalizeVertexConfig({ vertexProject, vertexLocation })).toThrow(VertexConfigError);
    }

    const model = { ...vCfg(), ...PROJ };
    const resolved = resolveHubConfig({ stateDir: useTempDir("kulo-vc-"), model });
    expect(resolved.model).toMatchObject(PROJ);
    expect(resolved.model.customProviders[0]).toMatchObject(PROJ);
    const doc = KuloSettingsDoc.definition.initial();
    hydrateSettingsFromConfig(doc, resolved);
    expect(toPublicSettingsView(doc, "/tmp/id").blocks.model.value).toMatchObject({ ...PROJ, customProviders: [PROJ] });
    applySettingsBlockUpdate(doc, "model", 1, { vertexProject: "new-proj", vertexLocation: "us-central1" });
    expect(doc.model.apiKey).toBe("gw-k");
    const rel = structuredClone(doc);
    hydrateSettingsFromConfig(rel, resolved);
    expect(rel.model.vertexProject).toBe("new-proj");
    rollbackSettingsToSnapshot(rel, rel.globalRevision, rel.globalRevision);
    expect(rel.model).toMatchObject(PROJ);
    const snap = JSON.stringify(rel);
    const partial = { apiMode: "google-vertex", vertexProject: "only", vertexLocation: "" };
    expect(() => applySettingsBlockUpdate(rel, "model", rel.revisions.model, partial)).toThrow();
    expect(JSON.stringify(rel)).toBe(snap);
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
    const oauth = { type: "oauth" as const, access: "a", refresh: "r", expires: Date.now() + 60_000 };
    let mgr!: KuloProviderManager;
    for (const gw of [false, true]) {
      const fn = stubDocs({ ids: ["gemini-pub"] });
      const m = mkMgr(vCfg(OFF, gw, false, ["g-manual"], "g-manual"));
      const id = gw ? "kulo-gateway" : PID;
      if (!gw) {
        mgr = m;
        expect(await m.refreshProvider(id)).toMatchObject({
          authenticated: false, modelCatalogSource: "official-documentation", configuredModels: [{ id: "g-manual" }],
        });
      }
      await m.credentials.modify(id, async () => ({
        type: "api_key", key: "saved", env: { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" },
      }));
      const readSpy = vi.spyOn(m.credentials, "read");
      const r = await disc(m, { providerId: id, apiKey: "draft", vertexProject: "bad/p" });
      expect(r).toMatchObject({ ok: true, source: "official-documentation", sourceUrl: DOC_URL });
      expect(r.models.every((x) => x.api === "google-vertex")).toBe(true);
      expect(r.models.map((x) => x.id)).toEqual(["gemini-pub", "gemini-prev"]);
      expect(readSpy).not.toHaveBeenCalled();
      expect(fn).toHaveBeenCalledTimes(gw ? 3 : 6);
      if (!gw) {
        await m.credentials.modify("openai-codex", async () => oauth);
        m.syncProviders(vCfg(OFF, false, false, ["g-manual"], MODEL), {});
        await m.setApiKey(PID, "new-k");
        await m.refreshProvider(PID);
        expect(await m.credentials.read(PID))
          .toMatchObject({ key: "new-k", env: { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" } });
        expect(await m.credentials.read("openai-codex")).toEqual(oauth);
        expect((await m.models.getAuth(PID))?.auth.apiKey).toBe("new-k");
        expect(m.models.getModels(PID).map((x) => x.id))
          .toEqual(expect.arrayContaining(["g-manual", MODEL, "gemini-pub"]));
      }
    }

    const errCases = [
      [{ status: 401 }, "HTTP 401", true],
      [{ status: 503 }, "HTTP 503", true],
      [{ ct: "text/plain", body: "txt" }, "HTML", false],
    ] as const;
    for (const [opts, token, checkRefresh] of errCases) {
      stubDocs(opts);
      const fail = await disc(mgr, { baseUrl: OFF, apiKey: "k", ...PROJ });
      expect(fail).toMatchObject({ ok: false, models: [] });
      expect(fail.error).toContain(token);
      expect(fail.error).not.toMatch(/认证|API Key|权限|密钥/);
      if (checkRefresh) {
        expect(fail.error).toContain("官方模型文档");
        await expect(mgr.refreshProvider(PID)).rejects.toThrow("官方模型文档");
      }
    }

    vi.unstubAllGlobals();
    const ep = await mockVertex();
    const other = await mockVertex();
    mgr.syncProviders(vCfg(ep.origin, false, false), {});
    await mgr.credentials.modify(PID, async () => ({
      type: "api_key", key: "3p-k", env: { KULO_API_KEY_ORIGIN: ep.origin },
    }));
    expect((await disc(mgr, { providerId: PID })).ok).toBe(true);
    expect(ep.calls.at(-1)?.key).toBe("3p-k");
    await disc(mgr, { providerId: PID, baseUrl: other.origin });
    expect(other.calls.at(-1)?.key).toBeUndefined();
  });

  it("probes & streams Express/project Vertex, origin-locks keys, and validates Hub HTTP routes", async () => {
    const ep = await mockVertex();
    const other = await mockVertex();
    for (const s of ["", "/v1", "/v1beta1"]) {
      ep.reset(200);
      expect((await probe(vCfg(ep.origin + s, false, false), { apiKey: "vk" })).ok).toBe(true);
      expect(ep.calls).toEqual([{
        method: "POST", url: `${s || "/v1"}${PUB}:generateContent`, key: "vk", auth: undefined,
        body: { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } },
      }]);
    }
    ep.reset(200);
    const mgr = mkMgr(vCfg(ep.origin, false, false));
    await mgr.setApiKey(PID, "vk");
    const out = await gen(mgr, mgr.models.getModel(PID, MODEL));
    expect(out.stopReason).toBe("stop");
    expect(out.content).toContainEqual({ type: "text", text: "ok" });
    expect(ep.calls.filter((c) => c.method === "POST")).toEqual([expect.objectContaining({
      url: `/v1${PUB}:streamGenerateContent?alt=sse`, key: "vk", auth: undefined,
    })]);

    ep.reset(403);
    const bad = await probe(vCfg(ep.origin, false, false), { apiKey: "bad" });
    expect(!bad.ok && bad.rawDetail?.includes("403") && ep.calls.length === 1).toBe(true);
    ep.reset(401);
    stubEnv({ KULO_API_KEY: "env-k", OPENAI_API_KEY: "oa-env" });
    expect(await probe(vCfg(OFF, false, false), { baseUrl: ep.origin }))
      .toMatchObject({ ok: false, title: "需要重新输入接口密钥" });
    expect(ep.calls[0]?.key ?? ep.calls[0]?.auth).toBeUndefined();

    ep.reset(200);
    const target = { api: "google-vertex" as const, baseUrl: ep.origin, model: MODEL, ...PROJ };
    expect((await probe(vCfg(ep.origin), { model: MODEL }, undefined, target)).ok).toBe(true);
    expect(ep.calls[0]).toMatchObject({ url: `${P_PATH}${PUB}:generateContent`, key: undefined });

    for (const gw of [false, true]) {
      ep.reset(200);
      const init = { ...vCfg(ep.origin, gw), apiKey: undefined };
      const m = mkMgr(init);
      const id = gw ? "kulo-gateway" : PID;
      await m.setApiKey(id, "vk");
      const oldM = m.models.getModel(id, MODEL)!;
      expect(oldM.baseUrl).toBe(`${ep.origin}${P_PATH}`);
      const nextP = { vertexProject: "123456789012", vertexLocation: "us-central1" };
      const patch = (b: KuloModelConfig, p: Record<string, unknown>) =>
        (gw ? { ...b, ...p } : { ...b, customProviders: [{ ...b.customProviders[0]!, ...p }] });
      const next = patch(init, nextP);
      m.syncProviders(next, {});
      expect((await m.models.getAuth(id))?.auth.apiKey).toBe("vk");
      expect((await gen(m, oldM)).stopReason).toBe("stop");
      const sseUrl = `/v1/projects/123456789012/locations/us-central1${PUB}:streamGenerateContent?alt=sse`;
      expect(ep.calls.filter((c) => c.method === "POST")).toEqual([expect.objectContaining({ url: sseUrl, key: "vk" })]);
      for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/global"]) {
        await disc(m, { providerId: id, baseUrl: `${ep.origin}${s}`, ...nextP });
      }
      expect(ep.calls.filter((c) => c.method === "GET").every((c) => c.url === PUB_LIST && !c.auth)).toBe(true);
      m.syncProviders(patch(next, { baseUrl: other.origin }), {});
      expect((await m.resolveProbeApiKey(id, other.origin)) ?? (await m.models.getAuth(id))).toBeUndefined();
    }

    ep.reset(200);
    const pubId = "api-vpub";
    const base = vCfg(ep.origin);
    const pubProv = {
      id: pubId, name: "Pub", preset: "google-vertex",
      api: "google-vertex" as const, baseUrl: OFF, models: [{ id: MODEL }],
    };
    const hub = await openTestHub({
      config: {
        stateDir: useTempDir("kulo-vh-"), enableLocalEnv: false, authToken: HUB_TEST_ADMIN_TOKEN,
        memory: { ...resolveHubConfig().memory, enabled: false },
        model: { ...base, apiKey: "", customProviders: [...base.customProviders, pubProv] },
      },
    });
    const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    registerCleanup(async () => {
      try {
        await srv.close();
      } finally {
        await hub.close();
      }
    });
    const api = createHubApiClient(srv.url, HUB_TEST_ADMIN_TOKEN);
    const post = (p: string, b?: unknown) => api.post<Record<string, any>>(p, b);

    const fn = stubDocs({ ids: ["gemini-http"] });
    const pub = await post("/api/providers/discover-models", {
      providerId: pubId, api: "google-vertex", vertexProject: "bad/p",
    });
    expect(pub.status).toBe(200);
    expect(pub.data).toMatchObject({ ok: true, source: "official-documentation", sourceUrl: DOC_URL });
    expect(pub.data.models.map((m: { id: string }) => m.id)).toEqual(["gemini-http", "gemini-prev"]);
    expect(pub.data.models.every((m: { api: string }) => m.api === "google-vertex")).toBe(true);
    expect(fn.mock.calls.filter(([u]) => String(u).includes("docs.cloud"))).toHaveLength(3);
    expect((await post(`/api/providers/${pubId}/vertex-catalog-auth`)).status).toBe(404);
    expect((await api.del(`/api/providers/${pubId}/vertex-catalog-auth`)).status).toBe(404);

    vi.unstubAllGlobals();
    await hub.setProviderApiKey(PID, "saved-vk");
    const dRes = await post("/api/providers/discover-models", { providerId: PID, api: "google-vertex", ...PROJ });
    expect(dRes.data.models.map((m: { id: string }) => m.id)).toEqual([MODEL]);
    const badD = await post("/api/providers/discover-models", {
      api: "google-vertex", baseUrl: ep.origin, vertexProject: "kulo-proj",
    });
    expect(badD.status).toBe(400);
    const pRes = await post("/api/model/probe", {
      providerId: PID, model: MODEL, vertexProject: "proj-2", vertexLocation: "us-central1",
    });
    expect(pRes.status === 200 && pRes.data.ok).toBe(true);
    expect(ep.calls.filter((c) => c.method === "POST").at(-1)).toMatchObject({
      url: `/v1/projects/proj-2/locations/us-central1${PUB}:generateContent`, key: "saved-vk",
    });
    const badP = await post("/api/model/probe", {
      providerId: PID, model: MODEL, vertexProject: "../bad", vertexLocation: "global",
    });
    expect(badP.status).toBe(400);
  });
});
