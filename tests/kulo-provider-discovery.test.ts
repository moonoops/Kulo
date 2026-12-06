import fs from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomModelConfig, CustomProviderApi } from "@kulo/protocol";
import {
  KuloHub, KuloProviderManager, KuloSettingsDoc, resolveHubConfig,
  type KuloDurableSettings, type KuloModelConfig,
} from "@kulo/hub";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { MAINSTREAM_PROVIDER_PRESETS } from "../packages/hub/src/providers.js";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { MAINSTREAM_PRESETS } from "../packages/web/src/features/settings/settings-helpers.js";
import { createMockHttpServer, type MockHttpHandler } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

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
const oa = (ex: Record<string, unknown> = {}) => ({
  type: "oauth" as const, access: "a", refresh: "r", expires: Date.now() + 3_600_000, ...ex,
});
const mVal = (h: KuloHub) => h.getSettingsView().blocks.model.value;
const setM = (h: KuloHub, p: Record<string, unknown>) =>
  h.updateSettingsBlock("model", h.getSettingsView().blocks.model.revision, p);
const upd = (d: KuloDurableSettings, p: Record<string, unknown>) =>
  applySettingsBlockUpdate(d, "model", d.revisions.model, p);
const sub = (p: string, ms: CustomModelConfig[]) => ({ subscriptionModels: { [p]: ms } });

function baseCfg(over: Partial<KuloModelConfig> = {}): KuloModelConfig {
  return {
    ...resolveHubConfig().model, baseUrl: "https://m.example/v1", apiMode: "openai-completions",
    defaultProvider: "api-test", defaultModel: "cfg-m", thinkingLevel: "off", contextWindow: 100_000,
    gatewayDisabled: true,
    customProviders: [{
      id: "api-test", name: "T", api: "openai-completions", baseUrl: "https://m.example/v1", models: [{ id: "cfg-m" }],
    }],
    ...over,
  };
}

function mkDoc(model = baseCfg({ apiKey: "syn-k" })) {
  const doc = KuloSettingsDoc.definition.initial();
  hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: useTempDir("kulo-s-"), model }));
  return doc;
}

async function openHub(opts: Parameters<typeof openTestHub>[0] = {}) {
  const hub = await openTestHub({
    ...opts,
    config: {
      stateDir: opts.config?.stateDir ?? useTempDir("kulo-d-"),
      enableLocalEnv: false, watchdogMinutes: 0, memory: { ...resolveHubConfig().memory, enabled: false }, ...opts.config,
    },
  });
  registerCleanup(() => hub.close());
  return hub;
}

async function mkProxy(getHandler: () => MockHttpHandler) {
  const up = await createMockHttpServer((q) => getHandler()(q));
  const socks = new Set<Duplex>();
  const conns: Array<{ authority: string, headers: http.IncomingHttpHeaders }> = [];
  const p = http.createServer((_q, r) => {
    r.writeHead(405);
    r.end();
  });
  p.on("connection", (s) => {
    socks.add(s);
    s.once("close", () => socks.delete(s));
  });
  p.on("connect", (req, client, head) => {
    conns.push({ authority: req.url ?? "", headers: req.headers });
    const dst = connect(up.port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) dst.write(head);
      client.pipe(dst);
      dst.pipe(client);
    });
    socks.add(dst);
    dst.once("close", () => socks.delete(dst));
    dst.on("error", () => client.destroy());
    client.on("error", () => dst.destroy());
  });
  await new Promise<void>((r) => p.listen(0, "127.0.0.1", r));
  const port = (p.address() as { port: number }).port;
  registerCleanup(async () => {
    for (const s of socks) s.destroy();
    await new Promise<void>((r) => p.close(() => r()));
  });
  return {
    baseUrl: "http://model-disc-unresolvable.invalid/v1",
    localUrl: `${up.origin}/v1`, proxyUrl: `http://pu:pp@127.0.0.1:${port}`,
    reqs: up.requests, conns,
  };
}

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  const ks = [
    "KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY",
    "KULO_HINDSIGHT_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  ];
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
    const dOai = (baseUrl: string, apiKey?: string) =>
      mgr.discoverModels({ api: "openai-completions", baseUrl, apiKey });

    for (const n of [1, 2]) expect((await dOai(px.baseUrl, "pk")).models.map((m) => m.id)).toEqual([`pm-${n}`]);
    expect(noDir).not.toHaveBeenCalled();
    const auth = "model-disc-unresolvable.invalid:80";
    expect(px.conns.map((c) => c.authority)).toEqual([auth, auth]);
    expect(px.conns[0]!.headers.authorization).toBeUndefined();
    expect(px.conns[0]!.headers["proxy-authorization"]).toBe(`Basic ${Buffer.from("pu:pp").toString("base64")}`);
    expect(px.reqs[0]).toMatchObject({
      pathname: "/v1/models", headers: { authorization: "Bearer pk", "cache-control": "no-cache, no-store" },
    });
    expect(px.reqs[0]!.headers["proxy-authorization"]).toBeUndefined();

    stubEnv({ NO_PROXY: ".invalid" });
    const dir = stubJ({ data: [{ id: "no-px" }] });
    expect((await dOai(px.baseUrl)).models[0]?.id).toBe("no-px");
    expect(dir).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    stubEnv({ NO_PROXY: "" });
    const c0 = px.conns.length;
    expect((await dOai(px.localUrl)).models[0]?.id).toBe("pm-3");
    expect(px.conns).toHaveLength(c0);

    let rKey: string | undefined;
    handler = (q) => {
      rKey = q.headers["x-api-key"] as string | undefined;
      return { status: 302, headers: { Location: "http://redir.invalid/models" } };
    };
    const red = await mgr.discoverModels({ api: "anthropic-messages", baseUrl: px.baseUrl, apiKey: "rk" });
    expect(red).toMatchObject({ ok: false, models: [] });
    expect(red.error).toContain("重定向");
    expect(rKey).toBe("rk");
    expect(px.conns).toHaveLength(c0 + 1);

    handler = () => new Promise(() => {});
    const stall = fetchLiveProviderModels({
      api: "openai-completions", baseUrl: px.baseUrl, signal: AbortSignal.timeout(50),
    });
    await expect(stall).rejects.toThrow(/取消|超时/);

    const bomb = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, "x"));
    handler = () => ({ status: 200, headers: { "Content-Encoding": "gzip" }, body: bomb });
    const zip = await dOai(px.baseUrl);
    expect(zip).toMatchObject({ ok: false, models: [] });
    expect(zip.error).toContain("大小限制");
  });

  it("discovers presets, Fish Audio, Gemini/Anthropic pagination, and enforces guards", async () => {
    const mgr = mkMgr();
    const d = (r: Parameters<KuloProviderManager["discoverModels"]>[0]) => mgr.discoverModels(r);
    const oai = (apiKey?: string) => d({ preset: "openai", api: "openai-responses", apiKey });
    const goo = (apiKey?: string) => d({ preset: "google", api: "google-generative-ai", apiKey });

    for (const p of MAINSTREAM_PROVIDER_PRESETS.filter((x) => x.api !== "google-vertex" && x.id !== "fish-audio")) {
      const f = stubJ({ data: [{ id: "live-m" }] });
      const r = await d({ preset: p.id, api: p.api, apiKey: "lk" });
      expect(r.ok && r.models.map((m) => m.id).join()).toBe("live-m");
      expect(f.mock.calls[0]![1]).toMatchObject({
        cache: "no-store", redirect: "error", headers: { "Cache-Control": "no-cache, no-store" },
      });
    }

    const vid = "933563129e564b19a115bedd57b7406a";
    const ff = qFetch([{ total: 1, items: [{ _id: vid, title: "V" }] }], [{ detail: "Bad" }, 401]);
    const fish = await d({ preset: "fish-audio", api: "openai-completions", apiKey: "fk" });
    expect(fish.models.map((m) => m.id)).toEqual(["s3-pro-free", "s3-pro", "s2.1-pro", "s2-pro"]);
    expect(fish.models[0]).toMatchObject({ purpose: "tts", protocolAdapter: "fish-tts", voices: ["default", vid] });
    expect(String(ff.mock.calls[0]![0])).toBe("https://api.fish.audio/model?page_size=20&self=true");
    expect(ff.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: "Bearer fk" } });
    expect((await d({ preset: "fish-audio", api: "openai-completions", apiKey: "bad" })).error).toContain("HTTP 401");

    for (const s of [401, 403, 404, 405, 429, 500]) {
      stubJ({ error: "e" }, s);
      const r = await oai("k");
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`HTTP ${s}`);
    }
    for (const b of [{ data: [] }, { models: [] }, { publisherModels: [] }]) {
      stubJ(b);
      expect(await oai()).toMatchObject({ ok: true, models: [] });
    }
    for (const b of [{}, { error: { message: "no" } }, { data: {} }, { data: [{ id: "" }] }, { data: [null] }]) {
      stubJ(b);
      expect(await oai()).toMatchObject({ ok: false, models: [] });
    }

    const seq = qFetch([{ data: [{ id: "m1" }] }], [{ data: [{ id: "m2" }] }], [{}, 403]);
    expect((await oai("k1")).models[0]?.id).toBe("m1");
    expect((await oai("k2")).models[0]?.id).toBe("m2");
    expect((await oai("k1")).ok).toBe(false);
    expect(seq).toHaveBeenCalledTimes(3);

    const gf = qFetch(
      [{
        models: [
          { name: "models/gc", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 2_000_000 },
          { name: "models/ge", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gl", supportedGenerationMethods: ["bidiGenerateContent"] },
        ],
        nextPageToken: "p2",
      }],
      [{ models: [{ name: "models/g2", supportedGenerationMethods: ["generateContent"] }] }],
    );
    const g = await goo("gk");
    expect(g.models.map((m) => [m.id, m.purpose ?? "chat"])).toEqual([["gc", "chat"], ["gl", "live"], ["g2", "chat"]]);
    expect(g.models[1]?.protocolAdapter).toBe("gemini-live");
    expect(g.models[0]?.contextWindow).toBe(2_000_000);
    expect(String(gf.mock.calls[1]![0])).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageToken=p2");
    expect(gf.mock.calls[0]![1].headers["x-goog-api-key"]).toBe("gk");

    const af = qFetch(
      [{ data: [{ id: "c1" }], has_more: true, last_id: "c1" }],
      [{ data: [{ id: "c2" }], has_more: false }],
      [{}, 401], [{ data: [{ id: "cp" }] }],
    );
    const ant = await d({ preset: "anthropic", api: "anthropic-messages", apiKey: "ak" });
    expect(ant.models.map((m) => m.id)).toEqual(["c1", "c2"]);
    expect(String(af.mock.calls[1]![0])).toBe("https://api.anthropic.com/v1/models?after_id=c1");
    expect(af.mock.calls[0]![1].headers).toMatchObject({ "anthropic-version": "2023-06-01", "x-api-key": "ak" });
    expect((await d({ baseUrl: "https://cp.example/v1", api: "anthropic-messages", apiKey: "pk" })).ok).toBe(true);
    expect(af.mock.calls[3]![1].headers.Authorization).toBe("Bearer pk");
    expect(af.mock.calls[3]![1].headers["x-api-key"]).toBeUndefined();

    const xo = stubJ({ data: [{ id: "p1" }], nextLink: "https://other.example/models" });
    expect((await oai("k")).ok).toBe(false);
    expect(xo).toHaveBeenCalledTimes(1);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("bad secret-k")));
    expect((await oai("secret-k")).error).not.toContain("secret-k");

    const pf = qFetch([{ data: [{ id: "p1" }], nextPageToken: "n" }], [{}, 503]);
    expect((await goo()).ok).toBe(false);
    pf.mockReset().mockImplementation(() => Promise.resolve(jRes({ data: [{ id: "s" }], nextPageToken: "same" })));
    expect((await goo()).ok).toBe(false);
    expect(pf).toHaveBeenCalledTimes(2);

    let page = 0;
    const inf = vi.fn(() => Promise.resolve(jRes({ data: [{ id: `m-${page++}` }], nextPageToken: String(page) })));
    vi.stubGlobal("fetch", inf);
    expect((await goo()).error).toContain("上限");
    expect(inf).toHaveBeenCalledTimes(100);

    const noF = vi.fn();
    vi.stubGlobal("fetch", noF);
    for (const api of ["bedrock-converse-stream", "pi-messages", "openai-codex-responses"] as CustomProviderApi[]) {
      expect((await d({ api, baseUrl: "https://u.example" })).ok).toBe(false);
    }
    expect(noF).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    let hits = 0;
    const dst = await createMockHttpServer(() => {
      hits += 1;
      return { data: [] };
    });
    const src = await createMockHttpServer(() => ({ status: 302, headers: { Location: `${dst.origin}/models` } }));
    expect((await d({ api: "anthropic-messages", baseUrl: src.origin, apiKey: "rk" })).ok).toBe(false);
    expect(hits).toBe(0);
  });
});

describe("Catalog provenance, subscriptions, and preset truth", () => {
  it("handles OAuth subscriptions, filters, custom/radius refresh, and locks presets to pi-ai", async () => {
    const mgr = mkMgr();
    const cat = (id: string) => mgr.getProviderCatalogItem(id);
    const nAnt = mgr.models.getProvider("anthropic")!;
    const id = "claude-manual-future";
    mgr.syncProviders(baseCfg(sub("anthropic", [
      { id, contextWindow: 240_000, maxTokens: 1024, vision: false, reasoning: false },
    ])), {});
    await mgr.credentials.modify("anthropic", async () => oa({ access: "sk-ant-oat01-sub" }));
    expect(mgr.models.getProvider("anthropic")!.auth).toBe(nAnt.auth);
    const model = mgr.models.getModel("anthropic", id)!;
    expect(model).toMatchObject({ id, api: "anthropic-messages", contextWindow: 240_000, maxTokens: 1024, input: ["text"] });
    expect(await cat("anthropic")).toMatchObject({ modelCatalogSource: "configured", models: [{ id }] });

    const evs = [
      {
        type: "message_start",
        message: {
          id: "m1", type: "message", role: "assistant", model: id,
          content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    const sse = evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    let authSeen: string | null = null;
    const out = await mgr.models.completeSimple(
      model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        fetch: vi.fn(async (u, i) => {
          const req = new Request(u, i);
          authSeen = req.headers.get("authorization");
          expect(req.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
          expect((await req.json()).model).toBe(id);
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        }),
        signal: AbortSignal.timeout(2_000),
      },
    );
    expect(out.stopReason).toBe("stop");
    expect(authSeen).toBe("Bearer sk-ant-oat01-sub");

    const nCodex = mgr.models.getProvider("openai-codex")!;
    const origC = nCodex.getModels()[0]!;
    mgr.syncProviders(baseCfg(sub("openai-codex", [{ id: origC.id, name: "Explicit", maxTokens: 999, thinkingEnabled: false }])), {});
    expect(mgr.models.getModel("openai-codex", origC.id))
      .toMatchObject({ api: origC.api, baseUrl: origC.baseUrl, name: "Explicit", maxTokens: 999 });
    mgr.syncProviders(baseCfg(), {});
    expect(mgr.models.getProvider("openai-codex")).toBe(nCodex);
    expect(await cat("openai-codex"))
      .toMatchObject({ models: [], modelCatalogSource: "preset", supportsModelDiscovery: false });

    const nCop = mgr.models.getProvider("github-copilot");
    expect(() => mgr.syncProviders(baseCfg(sub("github-copilot", [{ id: "unknown-fam" }])), {})).toThrow("无法确定");
    expect(mgr.models.getProvider("github-copilot")).toBe(nCop);

    const [okM, noM] = mgr.models.getModels("github-copilot");
    mgr.syncProviders(
      baseCfg({ defaultProvider: "github-copilot", defaultModel: okM!.id, customProviders: [] }),
      { worker: { id: "worker", label: "W", whenToUse: "t", prompt: "w", provider: "github-copilot", modelId: noM!.id } },
    );
    await mgr.credentials.modify("github-copilot", async () => oa({ availableModelIds: [okM!.id] }));
    expect(await cat("github-copilot"))
      .toMatchObject({ models: [{ id: okM!.id }], modelCatalogSource: "configured", supportsModelDiscovery: false });
    await expect(mgr.refreshProvider("github-copilot")).rejects.toThrow("不支持");
    mgr.syncProviders(baseCfg(sub("github-copilot", [{ id: okM!.id }, { id: noM!.id }])), {});
    expect((await cat("github-copilot")).configuredModels?.map((m) => m.id)).toEqual([okM!.id]);
    mgr.syncProviders(baseCfg(sub("github-copilot", [{ id: noM!.id }])), {});
    expect(await cat("github-copilot")).toMatchObject({ configuredModels: [], models: [] });

    mgr.syncProviders(baseCfg(), {});
    const rf = stubJ({}, 503);
    await expect(mgr.refreshProvider("api-test")).rejects.toThrow("授权状态");
    expect(rf).not.toHaveBeenCalled();
    await mgr.setApiKey("api-test", "ck");
    await expect(mgr.refreshProvider("api-test")).rejects.toThrow("HTTP 503");
    expect((await cat("api-test")).models.map((m) => m.id)).toEqual(["cfg-m"]);
    rf.mockImplementation(() => Promise.resolve(jRes({ data: [{ id: "rem-c" }] })));
    expect(await mgr.refreshProvider("api-test"))
      .toMatchObject({ modelCatalogSource: "configured", supportsModelDiscovery: true, models: [{ id: "cfg-m" }] });
    expect(mgr.models.getModel("api-test", "rem-c")).toBeDefined();

    const rBody = {
      baseUrl: "https://radius.pi.dev/v1",
      models: [{
        id: "rad-m", name: "L", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000,
      }],
    };
    rf.mockImplementation(() => Promise.resolve(jRes(rBody)));
    await mgr.credentials.modify("radius", async () => ({ type: "api_key", key: "rk" }));
    expect(await mgr.refreshProvider("radius")).toMatchObject({ modelCatalogSource: "remote", models: [{ id: "rad-m" }] });
    rf.mockImplementation(() => Promise.resolve(jRes({}, 503)));
    await expect(mgr.refreshProvider("radius")).rejects.toThrow("503");
    expect(await cat("radius")).toMatchObject({ modelCatalogSource: "preset", models: [] });
    rf.mockImplementation(() => Promise.resolve(jRes(rBody)));
    await mgr.refreshProvider("radius");
    expect(await mgr.logout("radius")).toMatchObject({ modelCatalogSource: "preset", models: [] });
    const pub = vi.fn().mockResolvedValue(true);
    rf.mockImplementation(() => Promise.resolve(jRes({}, 503)));
    await expect(mgr.models.getProvider("radius")!.refreshModels!({
      credential: oa({ gatewayConfig: rBody }), allowNetwork: true, force: true,
      signal: new AbortController().signal, publish: pub,
    })).rejects.toThrow("503");
    expect(pub).toHaveBeenCalled();
    expect(await cat("radius")).toMatchObject({ modelCatalogSource: "preset", models: [] });

    const piById = new Map(builtinProviders().map((p) => [p.id, p]));
    for (const p of MAINSTREAM_PROVIDER_PRESETS) {
      if (p.builtinId) {
        const pi = piById.get(p.builtinId)!;
        expect(p.baseUrl).toBe(p.id === "google-vertex" ? "https://aiplatform.googleapis.com" : pi.baseUrl);
        const apis = new Set<string>(pi.getModels().map((m) => m.api));
        if (apis.size > 0) expect(apis.has(p.api), p.id).toBe(true);
      } else expect(p.baseUrl).toMatch(/^https:\/\//);
      expect(MAINSTREAM_PRESETS.find((w) => w.id === p.id)).toMatchObject({ id: p.id, api: p.api, baseUrl: p.baseUrl });
    }
    const byId = (pid: string) => MAINSTREAM_PROVIDER_PRESETS.find((p) => p.id === pid);
    expect(byId("google")).toMatchObject({ name: "Gemini · AI Studio", api: "google-generative-ai" });
    expect(byId("google-vertex")).toMatchObject({ name: "Google Vertex AI", api: "google-vertex" });
    expect(byId("fish-audio")).toMatchObject({ name: "Fish Audio", baseUrl: "https://api.fish.audio/v1" });
    expect(byId("xai")?.api).toBe("openai-responses");
    expect(byId("openrouter")?.supportedApis).toEqual(expect.arrayContaining(["openai-completions", "anthropic-messages"]));
    expect(MAINSTREAM_PROVIDER_PRESETS.map((p) => p.id)).toEqual(expect.arrayContaining(["minimax-cn", "minimax"]));
  });

  it("persists, validates, rolls back, and resolves thinking for explicit OAuth subscriptions", () => {
    const subs: Record<string, CustomModelConfig[]> = {
      "openai-codex": [{ id: "m-codex", name: "Manual", reasoning: true }],
      anthropic: [{ id: "m-claude", modalities: ["text", "image"] }],
    };
    expect(resolveHubConfig({ model: { apiKey: "", subscriptionModels: subs } }).model.subscriptionModels).toEqual(subs);
    const doc = mkDoc({ ...baseCfg({ apiKey: "syn-k" }), subscriptionModels: subs });
    const pub = toPublicSettingsView(doc, "/tmp/id").blocks.model.value;
    expect(pub.subscriptionModels).toMatchObject(subs);
    expect(pub).not.toHaveProperty("apiKey");

    upd(doc, {
      subscriptionModels: {
        "openai-codex": [{
          id: " manual ", name: " M ", contextWindow: 256_000, maxTokens: 16_000,
          reasoning: true, thinkingLevels: [{ id: "deep", label: "深", value: "xhigh" }], unknown: "x",
        }],
      },
    });
    expect(doc.model).toMatchObject({ defaultProvider: "api-test", defaultModel: "cfg-m", apiKey: "syn-k" });
    const savedM = doc.model.subscriptionModels!["openai-codex"]![0]!;
    expect(savedM).toMatchObject({ id: "manual", name: "M", contextWindow: 256_000, maxTokens: 16_000 });
    expect(savedM).not.toHaveProperty("unknown");
    upd(doc, { thinkingLevel: "high" });
    const rel = structuredClone(doc);
    hydrateSettingsFromConfig(rel, resolveHubConfig({
      stateDir: useTempDir("kulo-r-"), model: sub("openai-codex", [{ id: "no-ov" }]),
    }));
    expect(rel.model.subscriptionModels!["openai-codex"]![0]?.id).toBe("manual");
    upd(rel, { subscriptionModels: {} });
    rollbackSettingsToSnapshot(rel, rel.globalRevision, rel.globalRevision);
    expect(rel.model.subscriptionModels!["openai-codex"]![0]?.id).toBe("manual");

    const aliases = builtinProviders().find((p) => p.id === "openrouter")!.getModels().filter((m) => m.id.startsWith("~"));
    expect(aliases.map((m) => m.id))
      .toEqual(expect.arrayContaining(["~anthropic/claude-sonnet-latest", "~google/gemini-pro-latest"]));
    const aDoc = mkDoc({ ...baseCfg(), defaultProvider: "openrouter", defaultModel: aliases[0]!.id });
    upd(aDoc, sub("openrouter", aliases.map((m) => ({ id: m.id }))));
    const aMgr = mkMgr();
    aMgr.syncProviders({ ...baseCfg(), subscriptionModels: aDoc.model.subscriptionModels }, {});
    for (const a of aliases) {
      expect(aMgr.models.getModel("openrouter", a.id)).toMatchObject({ id: a.id, api: a.api, baseUrl: a.baseUrl });
    }

    const invalids = [
      null, [], "bad", { "api-test": [] }, { "google-vertex": [] }, { unknown: [] },
      JSON.parse('{"__proto__":[]}'), { constructor: [] }, { "openai-codex": null },
      { "openai-codex": [null] }, { "openai-codex": [{ id: 7 }] }, { "openai-codex": [{ id: "" }] },
      { "openai-codex": [{ id: "bad m" }] }, { "openai-codex": [{ id: "../m" }] },
      { "openai-codex": [{ id: "m?k=v" }] }, { "openai-codex": [{ id: "a\nb" }] },
      { "openai-codex": [{ id: "same" }, { id: " same " }] }, { "github-copilot": [{ id: "unknown-future" }] },
    ];
    for (const bad of invalids) {
      const d = mkDoc();
      const snap = JSON.stringify(d);
      expect(() => upd(d, { subscriptionModels: bad })).toThrow();
      expect(JSON.stringify(d)).toBe(snap);
    }

    const reg = createModels();
    reg.setProvider(fauxProvider({ provider: "openai-codex", models: [{ id: "mc", reasoning: true }] }).provider);
    const tCfg = baseCfg(sub("openai-codex", [{
      id: "mc", reasoning: true, thinkingLevels: [{ id: "careful", label: "深", value: "xhigh" }],
    }]));
    const c1 = resolveModelThinkingSelection(reg, "openai-codex", "mc", "careful", tCfg);
    expect(c1.thinkingLevel).toBe("xhigh");
    expect(withThinkingLevelModels(reg).getModel("openai-codex", c1.model.modelId)?.thinkingLevelMap?.xhigh).toBe("xhigh");
    tCfg.subscriptionModels!["openai-codex"]![0]!.thinkingEnabled = false;
    expect(resolveModelThinkingSelection(reg, "openai-codex", "mc", "careful", tCfg).thinkingLevel).toBe("off");

    const antM = builtinProviders().find((p) => p.id === "anthropic")!.getModels();
    const fable = antM.find((m) => m.id === "claude-fable-5")!;
    expect(fable.thinkingLevelMap?.off).toBeNull();
    const lvl = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
    for (const vals of [["off"], ["off", "low", "medium", "high", "xhigh"]]) {
      const fd = mkDoc();
      upd(fd, sub("anthropic", [{
        id: fable.id, reasoning: true, thinkingEnabled: true,
        thinkingLevelMap: { off: "off" }, thinkingLevels: lvl(vals),
      }]));
      const sv = toPublicSettingsView(fd, "/tmp/id").blocks.model.value.subscriptionModels!.anthropic![0]!;
      expect(sv.thinkingLevelMap?.off).toBeNull();
      expect(sv.thinkingLevels!.some((l) => l.id === "off" || l.value === "off")).toBe(false);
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
    expect(od.model.subscriptionModels!.anthropic![0]?.thinkingEnabled).toBe(false);
    expect(() => upd(od, { defaultProvider: "constructor", defaultModel: "unknown", subscriptionModels: {} })).not.toThrow();
    expect(() => resolveModelThinkingSelection(
      createModels(), "constructor", "unknown", "off", baseCfg({ subscriptionModels: {} }),
    )).not.toThrow();
  });
});

describe("Default model selection, cascade cleanup, and gateway migration", () => {
  it("handles env defaults, unselected send guards, durable clear, and cascade cleanup", async () => {
    expect(resolveHubConfig().model).toMatchObject({ defaultModel: "", gatewayDisabled: true });
    stubEnv({ KULO_MODEL: "m1", KULO_DEFAULT_PROVIDER: "api-cfg", KULO_API_KEY: "sk-env" });
    expect(resolveHubConfig().model).toMatchObject({ defaultProvider: "api-cfg", defaultModel: "m1" });
    expect(resolveHubConfig().model.gatewayDisabled).toBeUndefined();
    expect(resolveHubConfig({ model: { defaultProvider: "", defaultModel: "" } }).model)
      .toMatchObject({ defaultProvider: "", defaultModel: "" });
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "" });

    const dir = useTempDir("kulo-def-");
    const faux = fauxProvider({ provider: "openai", models: [{ id: "cfg-m" }] });
    faux.setResponses([() => fauxAssistantMessage([fauxText("ok")])]);
    const models = createModels();
    models.setProvider(faux.provider);

    const h1 = await openHub({ models, config: { stateDir: dir } });
    expect(mVal(h1)).toMatchObject({ defaultModel: "", gatewayDisabled: true });
    expect((await h1.listProviders()).some((p) => p.id === "kulo-gateway")).toBe(false);

    const draft = await h1.createTopic();
    const before = (await h1.listTopics()).find((t) => t.id === draft.id);
    const sendOpts = { topicId: draft.id, requestId: "req-1" };
    await expect(h1.sendUserMessage("hi", sendOpts))
      .rejects.toMatchObject({ code: "model_not_selected", message: "请先选择供应商和模型，再发送消息。" });
    expect((await h1.listTopics()).find((t) => t.id === draft.id)).toEqual(before);
    expect((await h1.getTopicView(draft.id)).messages).toEqual([]);
    const cmdKey = `req:${draft.id}:req-1`;
    expect((await h1.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.processedCommands?.[cmdKey]).toBeUndefined();

    await setM(h1, {
      ...mVal(h1), defaultProvider: "api-cfg", defaultModel: "", gatewayDisabled: true,
      customProviders: [{
        id: "api-cfg", name: "C", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "cfg-m" }],
      }],
    });
    expect(mVal(h1)).toMatchObject({ defaultProvider: "api-cfg", defaultModel: "", gatewayDisabled: true });
    await setM(h1, { defaultProvider: "", defaultModel: "" });
    await h1.close();

    const h2 = await openHub({ models, config: { stateDir: dir } });
    expect(mVal(h2)).toMatchObject({ defaultProvider: "", defaultModel: "", gatewayDisabled: true });
    await setM(h2, { defaultProvider: "openai", defaultModel: "cfg-m", thinkingLevel: "off" });
    await expect(h2.sendUserMessage("hi", sendOpts)).resolves.toBeDefined();
    expect((await h2.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.processedCommands?.[cmdKey]).toBeDefined();

    const h3 = await openHub();
    const added = await setM(h3, {
      ...mVal(h3), defaultProvider: "api-demo", defaultModel: "d-chat",
      customProviders: [{
        id: "api-demo", name: "D", api: "openai-completions", baseUrl: "https://demo.example/v1",
        models: [
          { id: "d-chat", purpose: "chat" },
          { id: "d-tts", purpose: "tts", protocolAdapter: "openai-speech", voices: ["alloy"] },
          { id: "d-live", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
        ],
      }],
    });
    const v1 = await h3.voice.snapshot();
    expect(v1.tts).toMatchObject({ enabled: false, providerId: "api-demo", modelId: "d-tts", voice: "alloy" });
    expect(v1.call).toMatchObject({ enabled: false, providerId: "api-demo", modelId: "d-live", voice: "marin" });
    const roles = { ...added.settings.blocks.roles.value };
    const rId = Object.keys(roles)[0]!;
    roles[rId] = { ...roles[rId]!, provider: "api-demo", modelId: "d-chat", thinkingLevel: "high" };
    await h3.updateSettingsBlock("roles", added.settings.blocks.roles.revision, roles);
    const rem = await setM(h3, { ...mVal(h3), customProviders: [] });
    expect(mVal(h3)).toMatchObject({ defaultProvider: "", defaultModel: "" });
    const role = rem.settings.blocks.roles.value[rId]!;
    expect(role.provider ?? role.modelId).toBeUndefined();
    expect(role.thinkingLevel).toBe("auto");
    const v2 = await h3.voice.snapshot();
    expect(v2.tts).toMatchObject({ enabled: false, modelId: "", voice: "" });
    expect(v2.call).toMatchObject({ enabled: false, modelId: "", voice: "" });
    expect(v2.tts.providerId ?? v2.call.providerId).toBeUndefined();
  });

  it("migrates untouched legacy gateway to disabled while preserving configured gateways", async () => {
    const migrate = async (
      initModel: Partial<KuloModelConfig> | undefined,
      clearDisabled: boolean,
      reopenModel?: Partial<KuloModelConfig>,
    ) => {
      const stateDir = useTempDir("kulo-gw-");
      const h1 = await openHub({ config: { stateDir, ...(initModel ? { model: initModel } : {}) } });
      await h1.harness.commit(async (tx) => {
        const doc = await tx.doc(KuloSettingsDoc);
        delete doc.gatewayMigratedV2;
        if (clearDisabled) delete doc.model.gatewayDisabled;
      }, BACKGROUND_CONTEXT);
      await h1.close();
      return openHub({ config: { stateDir, ...(reopenModel ? { model: reopenModel } : {}) } });
    };

    const e2 = await migrate(undefined, true);
    expect(mVal(e2).gatewayDisabled).toBe(true);
    expect((await e2.listProviders()).some((p) => p.id === "kulo-gateway")).toBe(false);

    const u2 = await migrate({
      defaultModel: "legacy-chat", gatewayName: "Configured gw",
      gatewayDisabled: false, gatewayModels: [{ id: "legacy-chat", name: "Legacy" }],
    }, false, { defaultModel: "" });
    expect(mVal(u2)).toMatchObject({ defaultModel: "legacy-chat", gatewayName: "Configured gw" });
    expect(mVal(u2).gatewayDisabled).toBeUndefined();
    expect(mVal(u2).gatewayModels).toHaveLength(1);
    expect((await u2.listProviders()).some((p) => p.id === "kulo-gateway")).toBe(true);
  });
});
