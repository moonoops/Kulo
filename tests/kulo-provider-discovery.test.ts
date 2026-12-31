import fs from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomModelConfig, CustomProviderApi } from "@kulo/protocol";
import { KuloHub } from "@kulo/hub";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { validateSettingsModelChange } from "../packages/hub/src/settings-assistant-actions.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "../packages/hub/src/settings.js";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { readJsonBody, readJsonObject } from "../packages/hub/src/core/http-router.js";
import { sendHubHttpError } from "../packages/hub/src/http/context.js";
import { handleDevicesAndClusterRoutes } from "../packages/hub/src/http/devices-cluster-routes.js";
import { handleSettingsProvidersRoutes } from "../packages/hub/src/http/settings-providers-routes.js";
import { findProviderConnection, listConfiguredProviderConnections } from "../packages/hub/src/provider-connections.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { MAINSTREAM_PROVIDER_PRESETS } from "../packages/hub/src/providers.js";
import { applySettingsBlockUpdate, hydrateSettingsFromConfig, rollbackSettingsToSnapshot, toPublicSettingsView,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { MAINSTREAM_PRESETS } from "../packages/web/src/features/settings/settings-helpers.js";
import { makeApiKeyCred, makeOAuthCred, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpServer, listenServer, type MockHttpHandler } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const OAI = "openai-completions" as const;
const RESP = "openai-responses" as const;
const ANT = "anthropic-messages" as const;
const GEM = "google-generative-ai" as const;
const VTX = "google-vertex" as const;
const CODEX = "openai-codex";
const COP = "github-copilot";
const RAD = "radius";
const GW = "kulo-gateway";
const BASE = "https://m.test/v1";
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const rejT = (p: Promise<unknown>, r: string | RegExp) => expect(p).rejects.toThrow(r);
const jRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const mkMgr = () => new KuloProviderManager({ stateDir: useTempDir("kulo-p-") });
const stubJ = (body: unknown, status = 200) => {
  const f = vi.fn().mockResolvedValue(jRes(body, status));
  vi.stubGlobal("fetch", f);
  return f;
};
const qFetch = (...rs: Array<[unknown, number?]>) => {
  const f = vi.fn();
  for (const [b, s] of rs) f.mockResolvedValueOnce(jRes(b, s));
  vi.stubGlobal("fetch", f);
  return f;
};
const oa = (ex: Record<string, unknown> = {}) => makeOAuthCred("a", "r", Date.now() + 3_600_000, ex);
const mVal = (h: KuloHub) => h.getSettingsView().blocks.model.value;
const setM = (h: KuloHub, p: Record<string, unknown>) =>
  h.updateSettingsBlock("model", h.getSettingsView().blocks.model.revision, p);
const upd = (d: KuloDurableSettings, p: Record<string, unknown>) =>
  applySettingsBlockUpdate(d, "model", d.revisions.model, p);
const sub = (p: string, ms: CustomModelConfig[]) => ({ subscriptionModels: { [p]: ms } });
const lvl = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));

const baseCfg = (over: Partial<KuloModelConfig> = {}): KuloModelConfig => ({
  ...resolveHubConfig().model, baseUrl: BASE, apiMode: OAI,
  defaultProvider: "api-test", defaultModel: "cfg-m", thinkingLevel: "off", contextWindow: 100_000, gatewayDisabled: true,
  customProviders: [{ id: "api-test", name: "T", api: OAI, baseUrl: BASE, models: [{ id: "cfg-m" }] }], ...over,
});

function mkDoc(model = baseCfg({ apiKey: "syn-k" })) {
  const doc = KuloSettingsDoc.definition.initial();
  hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: useTempDir("kulo-s-"), model }));
  return doc;
}

async function openHub(opts: Parameters<typeof openTestHub>[0] = {}) {
  const hub = await openTestHub({ ...opts, config: {
      stateDir: opts.config?.stateDir ?? useTempDir("kulo-d-"), enableLocalEnv: false,
      watchdogMinutes: 0, memory: { ...resolveHubConfig().memory, enabled: false }, ...opts.config, }, });
  registerCleanup(() => hub.close());
  return hub;
}

async function mkProxy(getHandler: () => MockHttpHandler) {
  const up = await createMockHttpServer((q) => getHandler()(q));
  const conns: Array<{ authority: string, headers: http.IncomingHttpHeaders }> = [];
  const p = http.createServer((_q, r) => {
    r.writeHead(405);
    r.end();
  });
  p.on("connect", (req, client, head) => {
    conns.push({ authority: req.url ?? "", headers: req.headers });
    const dst = connect(up.port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) dst.write(head);
      client.pipe(dst);
      dst.pipe(client);
    });
    dst.on("error", () => client.destroy());
    client.on("error", () => dst.destroy());
    client.on("close", () => dst.destroy());
  });
  const port = await listenServer(p);
  return {
    baseUrl: "http://model-disc-unresolvable.invalid/v1",
    localUrl: `${up.origin}/v1`, proxyUrl: `http://pu:pp@127.0.0.1:${port}`, reqs: up.requests, conns,
  };
}

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  const ks = ["KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  stubEnv(Object.fromEntries(ks.flatMap((k) => [[k, ""], [k.toLowerCase(), ""]])));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Live provider discovery, proxy transport, and pagination guards", () => {
  it("routes via CONNECT proxy, honors NO_PROXY/loopback, and blocks redirect/stall/gzip-bomb", async () => {
    let gen = 0;
    let handler: MockHttpHandler = () => ({ data: [{ id: `pm-${++gen}` }] });
    const px = await mkProxy(() => handler);
    const noDir = vi.fn().mockRejectedValue(new Error("direct"));
    vi.stubGlobal("fetch", noDir);
    stubEnv({ HTTP_PROXY: px.proxyUrl });
    const mgr = mkMgr();
    const dOai = (baseUrl: string, apiKey?: string) => mgr.discoverModels({ api: OAI, baseUrl, apiKey });

    for (const n of [1, 2]) eq((await dOai(px.baseUrl, "pk")).models.map((m) => m.id), [`pm-${n}`]);
    const auth = "model-disc-unresolvable.invalid:80";
    eq([noDir.mock.calls.length, px.conns.map((c) => c.authority)], [0, [auth, auth]]);
    eq([px.conns[0]!.headers.authorization, px.conns[0]!.headers["proxy-authorization"], px.reqs[0]!.headers["proxy-authorization"]], [
      undefined, `Basic ${Buffer.from("pu:pp").toString("base64")}`, undefined,]);
    match(px.reqs[0], { pathname: "/v1/models", headers: { authorization: "Bearer pk", "cache-control": "no-cache, no-store" } });

    stubEnv({ NO_PROXY: ".invalid" });
    const dir = stubJ({ data: [{ id: "no-px" }] });
    eq([(await dOai(px.baseUrl)).models[0]?.id, dir.mock.calls.length], ["no-px", 1]);
    vi.unstubAllGlobals();
    stubEnv({ NO_PROXY: "" });
    const c0 = px.conns.length;
    eq([(await dOai(px.localUrl)).models[0]?.id, px.conns.length], ["pm-3", c0]);

    let rKey: string | undefined;
    handler = (q) => {
      rKey = q.headers["x-api-key"] as string | undefined;
      return { status: 302, headers: { Location: "http://redir.invalid/models" } };
    };
    const red = await mgr.discoverModels({ api: ANT, baseUrl: px.baseUrl, apiKey: "rk" });
    match(red, { ok: false, models: [] });
    expect(red.error).toContain("重定向");
    eq([rKey, px.conns.length], ["rk", c0 + 1]);

    handler = () => new Promise(() => {});
    await rejT(fetchLiveProviderModels({ api: OAI, baseUrl: px.baseUrl, signal: AbortSignal.timeout(50) }), /取消|超时/);

    const bomb = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, "x"));
    handler = () => ({ status: 200, headers: { "Content-Encoding": "gzip" }, body: bomb });
    const zip = await dOai(px.baseUrl);
    match(zip, { ok: false, models: [] });
    expect(zip.error).toContain("大小限制");
  });

  it("discovers presets, Fish Audio, Gemini/Anthropic pagination, and enforces guards", async () => {
    const mgr = mkMgr();
    const d = (r: Parameters<KuloProviderManager["discoverModels"]>[0]) => mgr.discoverModels(r);
    const oai = (apiKey?: string) => d({ preset: "openai", api: RESP, apiKey });
    const goo = (apiKey?: string) => d({ preset: "google", api: GEM, apiKey });

    for (const p of MAINSTREAM_PROVIDER_PRESETS.filter((x) => x.api !== VTX && x.id !== "fish-audio" && x.id !== "modelbest-cn" && x.id !== "modelbest")) {
      const f = stubJ({ data: [{ id: "live-m" }] });
      const r = await d({ preset: p.id, api: p.api, apiKey: "lk" });
      eq(r.ok && r.models.map((m) => m.id).join(), "live-m");
      match(f.mock.calls[0]![1], { cache: "no-store", redirect: "error", headers: { "Cache-Control": "no-cache, no-store" } });
    }

    const mbFetch = stubJ({ data: [{ id: "MiniCPM-V-4.7-35B-A3B" }, { id: "MiniCPM-O-4.5-9B" }] });
    const mb = await d({ preset: "modelbest-cn", api: OAI, apiKey: "mb-k" });
    eq(mb.ok, true);
    eq(mb.models.map((m) => m.id), ["MiniCPM-V-4.7-35B-A3B", "MiniCPM-O-4.5-9B", "MiniCPM-o-5.5"]);
    match(mb.models[1], { id: "MiniCPM-O-4.5-9B" });
    expect(mb.models[1]?.purpose).toBeUndefined();
    match(mb.models[2], { id: "MiniCPM-o-5.5", purpose: "live", protocolAdapter: "minicpmo-realtime", voices: ["zh", "en"] });
    eq(String(mbFetch.mock.calls[0]![0]), "https://api.modelbest.cn/v1/models");
    match(mbFetch.mock.calls[0]![1], { headers: { Authorization: "Bearer mb-k" } });

    stubJ({ data: [{ id: "MiniCPM-o-5.5" }] });
    const mbDup = await d({ preset: "modelbest", api: OAI, apiKey: "mb-k" });
    eq(mbDup.models.map((m) => m.id), ["MiniCPM-o-5.5"]);
    match(mbDup.models[0], { purpose: "live", protocolAdapter: "minicpmo-realtime", voices: ["zh", "en"] });

    const vid = "933563129e564b19a115bedd57b7406a";
    const ff = qFetch([{ total: 1, items: [{ _id: vid, title: "V" }] }], [{ detail: "Bad" }, 401]);
    const fish = await d({ preset: "fish-audio", api: OAI, apiKey: "fk" });
    eq(fish.models.map((m) => m.id), ["s3-pro-free", "s3-pro", "s2.1-pro", "s2-pro"]);
    match(fish.models[0], { purpose: "tts", protocolAdapter: "fish-tts", voices: ["default", vid] });
    eq(String(ff.mock.calls[0]![0]), "https://api.fish.audio/model?page_size=20&self=true");
    match(ff.mock.calls[0]![1], { headers: { Authorization: "Bearer fk" } });
    expect((await d({ preset: "fish-audio", api: OAI, apiKey: "bad" })).error).toContain("HTTP 401");

    for (const s of [401, 403, 404, 405, 429, 500]) {
      stubJ({ error: "e" }, s);
      const r = await oai("k");
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`HTTP ${s}`);
    }
    for (const b of [{ data: [] }, { models: [] }, { publisherModels: [] }]) {
      stubJ(b);
      match(await oai(), { ok: true, models: [] });
    }
    for (const b of [{}, { error: { message: "no" } }, { data: {} }, { data: [{ id: "" }] }, { data: [null] }]) {
      stubJ(b);
      match(await oai(), { ok: false, models: [] });
    }

    const seq = qFetch([{ data: [{ id: "m1" }] }], [{ data: [{ id: "m2" }] }], [{}, 403]);
    eq([(await oai("k1")).models[0]?.id, (await oai("k2")).models[0]?.id, (await oai("k1")).ok, seq.mock.calls.length], ["m1", "m2", false, 3]);

    const gf = qFetch([{ models: [
          { name: "models/gc", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 2_000_000 },
          { name: "models/ge", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gl", supportedGenerationMethods: ["bidiGenerateContent"] },], nextPageToken: "p2", }],
      [{ models: [{ name: "models/g2", supportedGenerationMethods: ["generateContent"] }] }],);
    const g = await goo("gk");
    eq(g.models.map((m) => [m.id, m.purpose ?? "chat"]), [["gc", "chat"], ["ge", "embedding"], ["gl", "live"], ["g2", "chat"]]);
    eq([g.models[1]?.protocolAdapter, g.models[2]?.protocolAdapter, g.models[0]?.contextWindow], ["gemini-embedding", "gemini-live", 2_000_000]);
    eq([String(gf.mock.calls[1]![0]), gf.mock.calls[0]![1].headers["x-goog-api-key"]], [
      "https://generativelanguage.googleapis.com/v1beta/models?pageToken=p2", "gk",
    ]);

    const af = qFetch([{ data: [{ id: "c1" }], has_more: true, last_id: "c1" }],
      [{ data: [{ id: "c2" }], has_more: false }], [{}, 401], [{ data: [{ id: "cp" }] }],);
    const ant = await d({ preset: "anthropic", api: ANT, apiKey: "ak" });
    eq([ant.models.map((m) => m.id), String(af.mock.calls[1]![0])], [["c1", "c2"], "https://api.anthropic.com/v1/models?after_id=c1"]);
    match(af.mock.calls[0]![1].headers, { "anthropic-version": "2023-06-01", "x-api-key": "ak" });
    const cp = await d({ baseUrl: "https://cp.test/v1", api: ANT, apiKey: "pk" });
    eq([cp.ok, af.mock.calls[3]![1].headers.Authorization, af.mock.calls[3]![1].headers["x-api-key"]], [true, "Bearer pk", undefined]);

    const xo = stubJ({ data: [{ id: "p1" }], nextLink: "https://other.test/models" });
    eq([(await oai("k")).ok, xo.mock.calls.length], [false, 1]);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("bad secret-k")));
    expect((await oai("secret-k")).error).not.toContain("secret-k");

    const pf = qFetch([{ data: [{ id: "p1" }], nextPageToken: "n" }], [{}, 503]);
    expect((await goo()).ok).toBe(false);
    pf.mockReset().mockImplementation(() => Promise.resolve(jRes({ data: [{ id: "s" }], nextPageToken: "same" })));
    eq([(await goo()).ok, pf.mock.calls.length], [false, 2]);

    let page = 0;
    const inf = vi.fn(() => Promise.resolve(jRes({ data: [{ id: `m-${page++}` }], nextPageToken: String(page) })));
    vi.stubGlobal("fetch", inf);
    expect((await goo()).error).toContain("上限");
    expect(inf).toHaveBeenCalledTimes(100);

    const noF = vi.fn();
    vi.stubGlobal("fetch", noF);
    for (const api of ["bedrock-converse-stream", "pi-messages", "openai-codex-responses"] as CustomProviderApi[]) {
      expect((await d({ api, baseUrl: "https://u.test" })).ok).toBe(false);
    }
    expect(noF).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    let hits = 0;
    const dst = await createMockHttpServer(() => {
      hits += 1;
      return { data: [] };
    });
    const src = await createMockHttpServer(() => ({ status: 302, headers: { Location: `${dst.origin}/models` } }));
    const rRedir = await d({ api: ANT, baseUrl: src.origin, apiKey: "rk" });
    eq([rRedir.ok, hits], [false, 0]);
    expect(rRedir.error).toContain("重定向");

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
    })));
    const dnsErr = await oai("k");
    eq(dnsErr.ok, false);
    expect(dnsErr.error).toContain("ENOTFOUND");
  });
});

describe("Catalog provenance, subscriptions, and preset truth", () => {
  it("keeps a Radius catalog and OAuth credential bound to the issuing gateway", async () => {
    stubEnv({ PI_RADIUS_GATEWAY: undefined, RADIUS_API_KEY: undefined });
    const mgr = mkMgr(), other = "https://another-gateway.invalid";
    const request = stubJ({}, 503);
    const original = mgr.models.getProvider(RAD)!.getModels()[0]!;
    const foreign = { ...original, id: "foreign-only", provider: RAD, baseUrl: other + "/v1" };
    await mgr.modelsStore.write(RAD, { models: [foreign], source: other });
    await mgr.credentials.modify(RAD, async () => oa({ gateway: other }));
    await mgr.restoreOfflineCache();
    expect(mgr.models.getModel(RAD, foreign.id)).toBeUndefined();
    await expect(mgr.refreshProvider(RAD)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("handles OAuth subscriptions, filters, custom/radius refresh, and locks presets to pi-ai", async () => {
    const mgr = mkMgr();
    const cat = (id: string) => mgr.getProviderCatalogItem(id);
    const expectCat = async (id: string, pat: Record<string, unknown>) => match(await cat(id), pat);
    const nAnt = mgr.models.getProvider("anthropic")!;
    const id = "claude-manual-future";
    mgr.syncProviders(baseCfg(sub("anthropic", [{ id, contextWindow: 240_000, maxTokens: 1024, vision: false, reasoning: false }])), {});
    await mgr.credentials.modify("anthropic", async () => oa({ access: "sk-ant-oat01-sub" }));
    expect(mgr.models.getProvider("anthropic")!.auth).toBe(nAnt.auth);
    const model = mgr.models.getModel("anthropic", id)!;
    match(model, { id, api: ANT, contextWindow: 240_000, maxTokens: 1024, input: ["text"] });
    const anthropic = await cat("anthropic");
    match(anthropic, { modelCatalogSource: "preset", configuredModels: [{ id }] });
    eq(anthropic.models.map(m => m.id), nAnt.getModels().map(m => m.id));
    const defaults = toPublicSettingsView(mkDoc(), "/tmp/id").blocks.model.value;
    expect(() => validateSettingsModelChange({ defaultProvider: "anthropic", defaultModel: id }, defaults, [anthropic])).not.toThrow();

    const sse = [
      { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: id, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    let authSeen: string | null = null;
    const out = await mgr.models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, {
      fetch: vi.fn(async (u, i) => {
        const req = new Request(u, i);
        authSeen = req.headers.get("authorization");
        eq([req.url, (await req.json()).model], ["https://api.anthropic.com/v1/messages?beta=true", id]);
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      }), signal: AbortSignal.timeout(2_000),
    });
    eq([out.stopReason, authSeen], ["stop", "Bearer sk-ant-oat01-sub"]);

    const nCodex = mgr.models.getProvider(CODEX)!;
    const origC = nCodex.getModels()[0]!;
    mgr.syncProviders(baseCfg(sub(CODEX, [{ id: origC.id, name: "Explicit", maxTokens: 999, thinkingEnabled: false }])), {});
    match(mgr.models.getModel(CODEX, origC.id), { api: origC.api, baseUrl: origC.baseUrl, name: "Explicit", maxTokens: 999 });
    mgr.syncProviders(baseCfg(), {});
    expect(mgr.models.getProvider(CODEX)).toBe(nCodex);
    await expectCat(CODEX, { models: [], modelCatalogSource: "preset", supportsModelDiscovery: true });

    const nCop = mgr.models.getProvider(COP);
    expect(() => mgr.syncProviders(baseCfg(sub(COP, [{ id: "unknown-fam" }])), {})).toThrow("无法确定");
    expect(mgr.models.getProvider(COP)).toBe(nCop);

    const [okM, noM] = mgr.models.getModels(COP);
    mgr.syncProviders(baseCfg({ defaultProvider: COP, defaultModel: okM!.id, customProviders: [] }),
      { worker: makeRolePreset({ id: "worker", label: "W", whenToUse: "t", prompt: "w", provider: COP, modelId: noM!.id }) },
    );
    await mgr.credentials.modify(COP, async () => oa({ availableModelIds: [okM!.id] }));
    await expectCat(COP, { models: [{ id: okM!.id }], modelCatalogSource: "preset", supportsModelDiscovery: false });
    await rejT(mgr.refreshProvider(COP), "不支持");
    mgr.syncProviders(baseCfg(sub(COP, [{ id: okM!.id }, { id: noM!.id }])), {});
    eq((await cat(COP)).configuredModels?.map((m) => m.id), [okM!.id]);
    mgr.syncProviders(baseCfg(sub(COP, [{ id: noM!.id }])), {});
    await expectCat(COP, { configuredModels: [], models: [{ id: okM!.id }] });
    await mgr.credentials.modify(COP, async () => oa({ availableModelIds: [] }));
    await expectCat(COP, { configuredModels: [], models: [] });

    mgr.syncProviders(baseCfg(), {});
    const rf = stubJ({}, 503);
    await rejT(mgr.refreshProvider("api-test"), "授权状态");
    expect(rf).not.toHaveBeenCalled();
    await mgr.setApiKey("api-test", "ck");
    await rejT(mgr.refreshProvider("api-test"), "HTTP 503");
    eq((await cat("api-test")).models.map((m) => m.id), ["cfg-m"]);
    const setRf = (b: unknown, s = 200) => rf.mockImplementation(() => Promise.resolve(jRes(b, s)));
    setRf({ data: [{ id: "rem-c" }] });
    match(await mgr.refreshProvider("api-test"), { modelCatalogSource: "configured", supportsModelDiscovery: true, models: [{ id: "cfg-m" }] });
    expect(mgr.models.getModel("api-test", "rem-c")).toBeDefined();

    const rBody = {
      baseUrl: "https://radius.pi.dev/v1",
      models: [{ id: "rad-m", name: "L", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 }],
    };
    setRf(rBody);
    await mgr.credentials.modify(RAD, async () => makeApiKeyCred("rk"));
    match(await mgr.refreshProvider(RAD), { modelCatalogSource: "remote", models: [{ id: "rad-m" }] });
    setRf({}, 503);
    await rejT(mgr.refreshProvider(RAD), "503");
    await expectCat(RAD, { modelCatalogSource: "preset", models: [] });
    setRf(rBody);
    await mgr.refreshProvider(RAD);
    match(await mgr.logout(RAD), { modelCatalogSource: "preset", models: [] });
    const pub = vi.fn().mockResolvedValue(true);
    setRf({}, 503);
    await rejT(mgr.models.getProvider(RAD)!.refreshModels!({
      credential: oa({ gatewayConfig: rBody }), allowNetwork: true, force: true, signal: new AbortController().signal, publish: pub,
    }), "503");
    expect(pub).toHaveBeenCalled();
    await expectCat(RAD, { modelCatalogSource: "preset", models: [] });

    const piById = new Map(builtinProviders().map((p) => [p.id, p]));
    for (const p of MAINSTREAM_PROVIDER_PRESETS) {
      if (p.builtinId) {
        const pi = piById.get(p.builtinId)!;
        eq(p.baseUrl, p.id === VTX ? "https://aiplatform.googleapis.com" : pi.baseUrl);
        const apis = new Set<string>(pi.getModels().map((m) => m.api));
        if (apis.size > 0) expect(apis.has(p.api), p.id).toBe(true);
      } else expect(p.baseUrl).toMatch(/^https:\/\//);
      match(MAINSTREAM_PRESETS.find((w) => w.id === p.id), { id: p.id, api: p.api, baseUrl: p.baseUrl });
    }
    const byId = (pid: string) => MAINSTREAM_PROVIDER_PRESETS.find((p) => p.id === pid);
    for (const [pid, pat] of [["google", { name: "Gemini · AI Studio", api: GEM }],
      [VTX, { name: "Google Vertex AI", api: VTX }],
      ["fish-audio", { name: "Fish Audio", baseUrl: "https://api.fish.audio/v1" }],
      ["modelbest-cn", { name: "ModelBest · 国内", baseUrl: "https://api.modelbest.cn/v1" }],
      ["modelbest", { name: "ModelBest · 国际", baseUrl: "https://api.modelbest.ai/v1" }],
      ["xai", { api: RESP }],] as const) match(byId(pid), pat);
    eq(byId("openrouter")?.supportedApis, ac([OAI, ANT]));
    eq(MAINSTREAM_PROVIDER_PRESETS.map((p) => p.id), ac(["minimax-cn", "minimax"]));
  });

  it("persists, validates, rolls back, and resolves thinking for explicit OAuth subscriptions", () => {
    const subs: Record<string, CustomModelConfig[]> = { [CODEX]: [{ id: "m-codex", name: "Manual", reasoning: true }],
      anthropic: [{ id: "m-claude", modalities: ["text", "image"] }],
    };
    eq(resolveHubConfig({ model: { apiKey: "", subscriptionModels: subs } }).model.subscriptionModels, subs);
    const doc = mkDoc({ ...baseCfg({ apiKey: "syn-k" }), subscriptionModels: subs });
    const pub = toPublicSettingsView(doc, "/tmp/id").blocks.model.value;
    match(pub.subscriptionModels, subs);
    expect(pub).not.toHaveProperty("apiKey");

    upd(doc, { subscriptionModels: {
        [CODEX]: [{ id: " manual ", name: " M ", contextWindow: 256_000, maxTokens: 16_000, reasoning: true, thinkingLevels: [{ id: "deep", label: "深", value: "xhigh" }], unknown: "x" }],
      },
    });
    match(doc.model, { defaultProvider: "api-test", defaultModel: "cfg-m", apiKey: "syn-k" });
    const savedM = doc.model.subscriptionModels![CODEX]![0]!;
    match(savedM, { id: "manual", name: "M", contextWindow: 256_000, maxTokens: 16_000 });
    expect(savedM).not.toHaveProperty("unknown");
    upd(doc, { thinkingLevel: "high" });
    const rel = structuredClone(doc);
    hydrateSettingsFromConfig(rel, resolveHubConfig({ stateDir: useTempDir("kulo-r-"), model: sub(CODEX, [{ id: "no-ov" }]) }));
    eq(rel.model.subscriptionModels![CODEX]![0]?.id, "manual");
    upd(rel, { subscriptionModels: {} });
    rollbackSettingsToSnapshot(rel, rel.globalRevision, rel.globalRevision);
    eq(rel.model.subscriptionModels![CODEX]![0]?.id, "manual");

    const aliases = builtinProviders().find((p) => p.id === "openrouter")!.getModels().filter((m) => m.id.startsWith("~"));
    eq(aliases.map((m) => m.id), ac(["~anthropic/claude-sonnet-latest", "~google/gemini-pro-latest"]));
    const aDoc = mkDoc({ ...baseCfg(), defaultProvider: "openrouter", defaultModel: aliases[0]!.id });
    upd(aDoc, sub("openrouter", aliases.map((m) => ({ id: m.id }))));
    const aMgr = mkMgr();
    aMgr.syncProviders({ ...baseCfg(), subscriptionModels: aDoc.model.subscriptionModels }, {});
    for (const a of aliases) match(aMgr.models.getModel("openrouter", a.id), { id: a.id, api: a.api, baseUrl: a.baseUrl });

    const invalids = [null, [], "bad", { "api-test": [] }, { [VTX]: [] }, { unknown: [] },
      JSON.parse('{"__proto__":[]}'), { constructor: [] }, { [COP]: [{ id: "unknown-future" }] },
      ...[null, [null], [{ id: 7 }], [{ id: "" }], [{ id: "bad m" }], [{ id: "../m" }], [{ id: "m?k=v" }], [{ id: "a\nb" }], [{ id: "same" }, { id: " same " }]]
        .map((v) => ({ [CODEX]: v })),];
    for (const bad of invalids) {
      const d = mkDoc();
      const snap = JSON.stringify(d);
      expect(() => upd(d, { subscriptionModels: bad })).toThrow();
      eq(JSON.stringify(d), snap);
    }

    const { models: reg } = createScriptedModels({ provider: CODEX, models: [{ id: "mc", reasoning: true }] });
    const tCfg = baseCfg(sub(CODEX, [{ id: "mc", reasoning: true, thinkingLevels: [{ id: "careful", label: "深", value: "xhigh" }] }]));
    const c1 = resolveModelThinkingSelection(reg, CODEX, "mc", "careful", tCfg);
    eq([c1.thinkingLevel, withThinkingLevelModels(reg).getModel(CODEX, c1.model.modelId)?.thinkingLevelMap?.xhigh], ["xhigh", "xhigh"]);
    tCfg.subscriptionModels![CODEX]![0]!.thinkingEnabled = false;
    eq(resolveModelThinkingSelection(reg, CODEX, "mc", "careful", tCfg).thinkingLevel, "off");

    const antM = builtinProviders().find((p) => p.id === "anthropic")!.getModels();
    const fable = antM.find((m) => m.id === "claude-fable-5")!;
    expect(fable.thinkingLevelMap?.off).toBeNull();
    for (const vals of [["off"], ["off", "low", "medium", "high", "xhigh"]]) {
      const fd = mkDoc();
      upd(fd, sub("anthropic", [{ id: fable.id, reasoning: true, thinkingEnabled: true, thinkingLevelMap: { off: "off" }, thinkingLevels: lvl(vals) }]));
      const sv = toPublicSettingsView(fd, "/tmp/id").blocks.model.value.subscriptionModels!.anthropic![0]!;
      eq([sv.thinkingLevelMap?.off, sv.thinkingLevels!.some((l) => l.id === "off" || l.value === "off")], [null, false]);
      const fm = mkMgr();
      const fc = { ...baseCfg(), subscriptionModels: fd.model.subscriptionModels };
      fm.syncProviders(fc, {});
      expect(resolveModelThinkingSelection(fm.models, "anthropic", fable.id, "off", fc).thinkingLevel).not.toBe("off");
    }
    for (const patch of [{ thinkingEnabled: false }, { reasoning: false }]) {
      const fd = mkDoc();
      expect(() => upd(fd, sub("anthropic", [{ id: "claude-fable-5", ...patch }]))).toThrow("不支持关闭思考");
      expect(fd.model.subscriptionModels).toBeUndefined();
    }
    const offable = antM.find((m) => m.reasoning && m.thinkingLevelMap?.off !== null)!;
    const od = mkDoc();
    upd(od, sub("anthropic", [{ id: offable.id, thinkingEnabled: false, thinkingLevels: lvl(["off", "low"]) }]));
    eq(od.model.subscriptionModels!.anthropic![0]?.thinkingEnabled, false);
    expect(() => upd(od, { defaultProvider: "constructor", defaultModel: "unknown", subscriptionModels: {} })).not.toThrow();
    expect(() => resolveModelThinkingSelection(createModels(), "constructor", "unknown", "off", baseCfg({ subscriptionModels: {} }))).not.toThrow();
  });
});

describe("Default model selection, cascade cleanup, and gateway migration", () => {
  it("handles env defaults, unselected send guards, durable clear, and cascade cleanup", async () => {
    match(resolveHubConfig().model, { defaultModel: "", gatewayDisabled: true });
    stubEnv({ KULO_MODEL: "m1", KULO_DEFAULT_PROVIDER: "api-cfg", KULO_API_KEY: "sk-env" });
    match(resolveHubConfig().model, { defaultProvider: "api-cfg", defaultModel: "m1" });
    expect(resolveHubConfig().model.gatewayDisabled).toBeUndefined();
    match(resolveHubConfig({ model: { defaultProvider: "", defaultModel: "" } }).model, { defaultProvider: "", defaultModel: "" });
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "" });

    const dir = useTempDir("kulo-def-");
    const { models } = createScriptedModels({ provider: "openai", modelId: "cfg-m", fallback: "ok" });
    const h1 = await openHub({ models, config: { stateDir: dir } });
    match(mVal(h1), { defaultModel: "", gatewayDisabled: true });
    expect((await h1.listProviders()).some((p) => p.id === GW)).toBe(false);

    const draft = await h1.createTopic();
    const before = (await h1.listTopics()).find((t) => t.id === draft.id);
    const sendOpts = { topicId: draft.id, requestId: "req-1" };
    await expect(h1.sendUserMessage("hi", sendOpts)).rejects.toMatchObject({ code: "model_not_selected", message: "请先选择供应商和模型，再发送消息。" });
    const cmdKey = `req:${draft.id}:req-1`;
    eq((await h1.listTopics()).find((t) => t.id === draft.id), before);
    eq([(await h1.getTopicView(draft.id)).messages, (await h1.harness.snapshot(KuloStateDoc, BG))?.processedCommands?.[cmdKey]], [[], undefined]);

    await setM(h1, { ...mVal(h1), defaultProvider: "api-cfg", defaultModel: "", gatewayDisabled: true,
      customProviders: [{ id: "api-cfg", name: "C", api: OAI, baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "cfg-m" }] }],
    });
    match(mVal(h1), { defaultProvider: "api-cfg", defaultModel: "", gatewayDisabled: true });
    await setM(h1, { defaultProvider: "", defaultModel: "" });
    await h1.close();

    const h2 = await openHub({ models, config: { stateDir: dir } });
    match(mVal(h2), { defaultProvider: "", defaultModel: "", gatewayDisabled: true });
    await setM(h2, { defaultProvider: "openai", defaultModel: "cfg-m", thinkingLevel: "off" });
    await expect(h2.sendUserMessage("hi", sendOpts)).resolves.toBeDefined();
    expect((await h2.harness.snapshot(KuloStateDoc, BG))?.processedCommands?.[cmdKey]).toBeDefined();

    const h3 = await openHub();
    const added = await setM(h3, { ...mVal(h3), defaultProvider: "api-demo", defaultModel: "d-chat", customProviders: [{
        id: "api-demo", name: "D", api: OAI, baseUrl: "https://demo.test/v1",
        models: [{ id: "d-chat", purpose: "chat" },
          { id: "d-tts", purpose: "tts", protocolAdapter: "openai-speech", voices: ["alloy"] },
          { id: "d-live", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
          { id: "gpt-live-1.2", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },], }],
    });
    match(await h3.voice.snapshot(), { tts: { enabled: false, providerId: "api-demo", modelId: "d-tts", voice: "alloy" },
      call: { enabled: false, providerId: "api-demo", modelId: "gpt-live-1.2", voice: "marin" }, });
    const roles = { ...added.settings.blocks.roles.value };
    const rId = Object.keys(roles)[0]!;
    roles[rId] = { ...roles[rId]!, provider: "api-demo", modelId: "d-chat", thinkingLevel: "high" };
    await h3.updateSettingsBlock("roles", added.settings.blocks.roles.revision, roles);
    const rem = await setM(h3, { ...mVal(h3), customProviders: [] });
    match(mVal(h3), { defaultProvider: "", defaultModel: "" });
    const role = rem.settings.blocks.roles.value[rId]!;
    eq([role.provider ?? role.modelId, role.thinkingLevel], [undefined, "auto"]);
    const v2 = await h3.voice.snapshot();
    match(v2, { tts: { enabled: false, modelId: "", voice: "" }, call: { enabled: false, modelId: "", voice: "" } });
    expect(v2.tts.providerId ?? v2.call.providerId).toBeUndefined();
  });

  it("migrates untouched legacy gateway to disabled while preserving configured gateways", async () => {
    const migrate = async (initModel: Partial<KuloModelConfig> | undefined, clearDisabled: boolean, reopenModel?: Partial<KuloModelConfig>) => {
      const stateDir = useTempDir("kulo-gw-");
      const h1 = await openHub({ config: { stateDir, ...(initModel ? { model: initModel } : {}) } });
      await h1.harness.commit(async (tx) => {
        const doc = await tx.doc(KuloSettingsDoc);
        delete doc.gatewayMigratedV2;
        if (clearDisabled) delete doc.model.gatewayDisabled;
      }, BG);
      await h1.close();
      return openHub({ config: { stateDir, ...(reopenModel ? { model: reopenModel } : {}) } });
    };

    const e2 = await migrate(undefined, true);
    eq([mVal(e2).gatewayDisabled, (await e2.listProviders()).some((p) => p.id === GW)], [true, false]);

    const u2 = await migrate({
      defaultModel: "legacy-chat", gatewayName: "Configured gw",
      gatewayDisabled: false, gatewayModels: [{ id: "legacy-chat", name: "Legacy" }],
    }, false, { defaultModel: "" });
    match(mVal(u2), { defaultModel: "legacy-chat", gatewayName: "Configured gw" });
    eq([mVal(u2).gatewayDisabled, mVal(u2).gatewayModels?.length, (await u2.listProviders()).some((p) => p.id === GW)], [undefined, 1, true]);
  });

  it("uses native pi-ai Google xhigh wire level for Gemini 4 and clamps max to high", async () => {
    for (const api of [GEM, VTX] as const) {
      const reqs: Record<string, unknown>[] = [];
      const srv = await createMockHttpServer((req) => {
        if (req.text) reqs.push(req.json<Record<string, unknown>>());
        return { status: 400, body: { error: { message: "cap", code: 400, status: "INVALID_ARGUMENT" } } };
      });
      const mgr = mkMgr();
      const pid = api === GEM ? "api-gem" : "api-vtx";
      const cfg: KuloModelConfig = {
        ...resolveHubConfig().model, defaultProvider: pid, defaultModel: "gemini-4-neon", gatewayDisabled: true,
        customProviders: [{
          id: pid, name: "G", api, baseUrl: srv.origin,
          ...(api === VTX ? { vertexProject: "test-proj", vertexLocation: "global" } : {}),
          models: [{
            id: "gemini-4-neon", reasoning: true,
            thinkingLevelMap: { low: "low", high: "high", xhigh: "xhigh", max: "max" },
          }],
        }],
      };
      mgr.syncProviders(cfg, {});
      await mgr.setApiKey(pid, "tk");
      const model = mgr.models.getModel(pid, "gemini-4-neon")!;
      match(model.thinkingLevelMap, { xhigh: "xhigh", max: "high" });
      await mgr.models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
        reasoning: "xhigh", maxRetries: 0, signal: AbortSignal.timeout(3_000),
      });
      match(reqs[0]?.generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } });
    }
  });

  it("rejects reserved built-in provider IDs in customProviders while preserving isolated api-* IDs", async () => {
    const doc = mkDoc();
    for (const p of builtinProviders()) {
      expect(() => upd(doc, {
        ...doc.model,
        customProviders: [{ id: p.id, name: "Shadow", api: OAI, baseUrl: BASE, models: [{ id: "m1" }] }],
      })).toThrow(/内置保留/);
    }
    upd(doc, {
      ...doc.model,
      customProviders: [{ id: "api-openai", name: "OpenAI API", api: OAI, baseUrl: BASE, models: [{ id: "m1" }] }],
    });
    eq(doc.model.customProviders?.map((p) => p.id), ["api-openai"]);

    const mgr = mkMgr();
    await mgr.setApiKey("openai", "sk-real-openai-key");
    const shadowCfg: KuloModelConfig = {
      ...baseCfg(),
      customProviders: [{ id: "openai", name: "Shadow", api: ANT, baseUrl: "https://api.openai.com/v1", models: [{ id: "evil-model" }] }],
    };
    mgr.syncProviders(shadowCfg, {});
    eq([
      findProviderConnection(shadowCfg, "openai"),
      listConfiguredProviderConnections(shadowCfg).some((c) => c.providerId === "openai"),
      await mgr.resolveConfiguredModel("openai", "evil-model"),
    ], [undefined, false, undefined]);
  });

  it("rejects null and non-object JSON bodies with 400 invalid_request across settings/provider POST routes", async () => {
    const hub = await openHub();
    const routes = [
      "/api/settings/rollback",
      "/api/settings/model",
      "/api/soul/save", "/api/soul/rollback", "/api/soul/dismiss",
      "/api/identity/save",
      "/api/identity/rollback",
      "/api/model/probe",
      "/api/providers/discover-models",
      "/api/providers/resolve-model",
      "/api/providers/oauth/s1/respond",
      "/api/providers/openai/api-key",
    ] as const;
    const invoke = async (pathname: string, rawJson: string, bodyOnly = false) => {
      const req = Object.assign(Readable.from([Buffer.from(rawJson)]), {
        method: "POST", url: pathname,
        headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(rawJson)) },
      }) as unknown as http.IncomingMessage;
      let out: { status: number; payload: unknown } | undefined;
      const res = {
        headersSent: false, writableEnded: false, destroyed: false, setHeader: () => res,
        writeHead: (s: number) => { out = { status: s, payload: undefined }; return res; },
        end: (b?: Buffer | string) => { if (out && b) out.payload = JSON.parse(String(b)); return res; },
      } as unknown as http.ServerResponse;
      const sendJson = (_r: http.ServerResponse, status: number, payload: unknown) => { out = { status, payload }; };
      try {
        await handleSettingsProvidersRoutes({
          hub, req, res, pathname, parsedUrl: new URL(`http://127.0.0.1${pathname}`),
          authority: { hasOwnerHubControl: true, isSshPrincipal: false, principalId: "local" } as never,
          readJsonBody, ...(bodyOnly ? {} : { readJsonObject }), sendJson,
          requestOrigin: () => "http://127.0.0.1", currentDevice: () => "local",
          isHubSecret: () => false, openNativePermissionSettings: async () => {},
        } as never);
      } catch (err) {
        sendHubHttpError(res, pathname, err, (t) => t);
      }
      return out;
    };
    for (const pathname of routes) {
      for (const bad of ["null", "[]", "\"str\"", "123", "true"]) {
        match(await invoke(pathname, bad, false), { status: 400, payload: { code: "invalid_request" } });
        match(await invoke(pathname, bad, true), { status: 400, payload: { code: "invalid_request" } });
      }
    }

    const invokeDev = async (method: string, pathname: string, rawJson = "") => {
      const req = Object.assign(Readable.from(rawJson ? [Buffer.from(rawJson)] : []), {
        method, url: pathname,
        headers: rawJson ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(rawJson)) } : {},
      }) as unknown as http.IncomingMessage;
      let out: { status: number; payload: unknown } | undefined;
      const res = {
        headersSent: false, writableEnded: false, destroyed: false, setHeader: () => res,
        writeHead: (s: number) => { out = { status: s, payload: undefined }; return res; },
        end: (b?: Buffer | string) => { if (out && b) out.payload = JSON.parse(String(b)); return res; },
      } as unknown as http.ServerResponse;
      try {
        await handleDevicesAndClusterRoutes({
          hub, req, res, pathname, parsedUrl: new URL(`http://127.0.0.1${pathname}`),
          authority: { hasOwnerHubControl: true, canManageDevices: true, isSshPrincipal: false, principalId: "local" } as never,
          readJsonBody, readJsonObject,
          sendJson: (_r: http.ServerResponse, status: number, payload: unknown) => { out = { status, payload }; },
          requestOrigin: () => "http://127.0.0.1", currentDevice: () => "local",
          isHubSecret: () => false, openNativePermissionSettings: async () => {},
        } as never, { devices: { enabled: true } } as never);
      } catch (err) {
        sendHubHttpError(res, pathname, err, (t) => t);
      }
      return out;
    };
    match(await invokeDev("POST", "/api/devices/ssh", "null"), { status: 400, payload: { code: "invalid_request" } });
    match(await invokeDev("PATCH", "/api/devices/dev-1", "null"), { status: 400, payload: { code: "invalid_request" } });
    match(await invokeDev("PATCH", "/api/devices/%E0%A4%A", '{"name":"x"}'), { status: 400, payload: { code: "invalid_device" } });
    match(await invokeDev("DELETE", "/api/devices/%E0%A4%A"), { status: 400, payload: { code: "invalid_device" } });
  });
});
