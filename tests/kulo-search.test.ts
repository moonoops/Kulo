import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type {
  CustomProviderConfig, SearchFailure, SearchPlanInput,
  SearchPlanView, SearchSnapshot, WebSearchInput,
} from "@kulo/protocol";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloSearch, KuloSearchDoc } from "../packages/hub/src/search.js";
import { fetchSearchPageAdapter, runSearchAdapter } from "../packages/hub/src/search-adapters.js";
import { fetchWebPage } from "../packages/hub/src/web-content.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

vi.mock("../packages/hub/src/search-adapters.js", async (o) => ({
  ...await o<typeof import("../packages/hub/src/search-adapters.js")>(),
  runSearchAdapter: vi.fn(),
  fetchSearchPageAdapter: vi.fn(),
}));
vi.mock("../packages/hub/src/web-content.js", async (o) => ({
  ...await o<typeof import("../packages/hub/src/web-content.js")>(),
  fetchWebPage: vi.fn(),
}));

const NODE = "search-http-worker-token";
const KA = "tvly-key-primary";
const KB = "tvly-key-secondary";
const SRC = { id: "docs", title: "API", url: "https://developers.openai.com/api/docs/", snippet: "Docs." };
const runM = vi.mocked(runSearchAdapter);
const fetchM = vi.mocked(fetchSearchPageAdapter);
const pageM = vi.mocked(fetchWebPage);
const tav = (name = "T1", x: Partial<SearchPlanInput> = {}): SearchPlanInput => ({ name, adapter: "tavily", apiKey: KA, ...x });
const upErr = (failure: SearchFailure) => Object.assign(new Error(`Echo ${KA}`), { failure });
const ed = (p: SearchPlanView, x: Partial<SearchPlanInput> = {}): SearchPlanInput => ({
  id: p.id, expectedRevision: p.revision, name: p.name, adapter: p.adapter,
  enabled: p.enabled, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), ...x,
});
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const models = createModels();
models.setProvider(fauxProvider({ provider: "sp", models: [{ id: "m" }] }).provider);

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({
    KULO_SEARCH_API_KEY: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
  runM.mockReset().mockResolvedValue({ sources: [SRC] });
  fetchM.mockReset().mockResolvedValue(undefined);
  pageM.mockReset().mockResolvedValue({ url: SRC.url, title: SRC.title, content: "Full", truncated: false, sources: [SRC] });
});
afterEach(() => vi.restoreAllMocks());

async function svc(opts: {
  dir?: string; sqlite?: boolean; attemptTimeoutMs?: number; timeoutMs?: number;
  preservePreset?: boolean; initialize?: boolean; fetch?: typeof fetch; pageFetch?: typeof fetch;
  migrateNativePlan?: (p: { providerId: string; modelId: string; enabled: boolean }) => Promise<void | boolean>;
} = {}) {
  const dir = opts.dir ?? useTempDir("kulo-search-");
  const st = opts.sqlite || opts.dir ? await openNodeSqliteStorage(path.join(dir, "state.sqlite")) : new MemoryStorage();
  const harness = await Harness.open(st, { models, registry: createRegistry() }, BG);
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await harness.close(BG);
  };
  registerCleanup(close);
  const credentials = new FileCredentialStore(path.join(dir, "credentials.json"));
  const service = new KuloSearch({ harness, credentials, ...opts });
  if (opts.initialize !== false) {
    await service.initialize();
    if (!opts.preservePreset) {
      const exa = (await service.snapshot()).plans.find((p) => p.adapter === "exa");
      if (exa) await service.remove(exa.id, exa.revision);
    }
  }
  return { dir, harness, credentials, service, close };
}

type Seed = {
  id: string; adapter: "tavily" | "brave" | "duckduckgo" | "native";
  baseUrl?: string; apiKey?: string; providerId?: string; modelId?: string; enabled?: boolean; tv?: number;
};
async function runLegacy(seeds: Seed[], opts: Parameters<typeof svc>[0] = {}) {
  const f = await svc({ initialize: false, ...opts });
  for (const s of seeds) {
    const origin = s.baseUrl ? new URL(s.baseUrl).origin : undefined;
    const ref = s.apiKey ? `search:${s.id}` : undefined;
    if (ref) await f.credentials.modify(ref, async () => ({ type: "api_key", key: s.apiKey, env: { KULO_API_KEY_ORIGIN: origin! } }));
    await f.harness.commit(async (tx) => {
      const d = await tx.doc(KuloSearchDoc);
      d.plans[s.id] = {
        id: s.id, name: s.id, adapter: s.adapter, enabled: s.enabled ?? true,
        revision: 7, status: "ready", createdAt: 1, updatedAt: 1,
        ...(s.baseUrl ? { baseUrl: s.baseUrl } : {}), ...(s.providerId ? { providerId: s.providerId } : {}),
        ...(s.modelId ? { modelId: s.modelId } : {}), ...(ref ? { credentialRef: ref } : {}),
        ...(origin ? { credentialOrigin: origin } : {}), ...(s.tv ? { transportVersion: s.tv } : {}),
      };
      d.order.push(s.id);
      d.revision++;
      d.legacyImported = true;
    }, BG);
  }
  if (opts.initialize !== false) await f.service.initialize();
  return f;
}

async function httpHub(stateDir?: string, opts: { keepPreset?: boolean; customProviders?: CustomProviderConfig[] } = {}) {
  const f = await createHubFixture({
    prefix: "kulo-s-http-", http: true,
    scripted: { provider: "openai", models: [{ id: "main-m" }, { id: "search-m" }] },
    config: {
      ...(stateDir ? { stateDir } : {}), envTokens: { node: NODE }, workerEnvIds: ["node"], enableLocalEnv: false,
      model: {
        defaultProvider: "openai", defaultModel: "main-m", apiKey: "",
        ...(opts.customProviders ? { customProviders: opts.customProviders } : {}),
      },
    },
  });
  if (!stateDir && !opts.keepPreset) {
    for (const p of (await f.hub.search.snapshot()).plans) await f.hub.search.remove(p.id, p.revision);
  }
  const api = f.api!;
  const add = async (inp: SearchPlanInput) => {
    const r = await api.post<SearchSnapshot>("/api/search/plans", inp);
    expect(r.status).toBe(200);
    return r.data;
  };
  const testP = <T = unknown>(p: SearchPlanView) => api.post<T>(`/api/search/plans/${p.id}/test`, { expectedRevision: p.revision });
  const delP = <T = unknown>(p: SearchPlanView) => api.del<T>(`/api/search/plans/${p.id}?expectedRevision=${p.revision}`);
  const ordP = <T = unknown>(ids: string[], expectedRevision: number) => api.patch<T>("/api/search/order", { ids, expectedRevision });
  return { ...f, api, add, testP, delP, ordP };
}

describe("search management HTTP & Hub integration", () => {
  it("handles Exa preset, auth guards, CRUD/order/conflicts, redaction, fallback & restart", async () => {
    const f = await httpHub(undefined, { keepPreset: true });
    const { api } = f;
    const preset = (await api.get<SearchSnapshot>("/api/search")).data.plans[0]!;
    expect(preset).toMatchObject({ adapter: "exa", enabled: true, baseUrl: "https://mcp.exa.ai/mcp" });
    expect((await f.testP(preset)).status).toBe(200);
    expect(runM.mock.calls[0]![0]).toMatchObject({ plan: { adapter: "exa" }, apiKey: undefined });
    expect((await f.delP<SearchSnapshot>(preset)).data.plans).toEqual([]);

    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/search"], ["POST", "/api/search/plans", { name: "T", adapter: "tavily" }],
      ["PATCH", "/api/search/order", { ids: [], expectedRevision: 0 }],
      ["DELETE", "/api/search/plans/m?expectedRevision=1"], ["POST", "/api/search/plans/m/test", { expectedRevision: 1 }],
    ];
    for (const token of [null, NODE]) {
      for (const [m, r, body] of routes) expect((await api.request(m, r, { body, token })).status).toBe(401);
    }
    for (const apiKey of [ADMIN, NODE]) {
      const r = await api.post("/api/search/plans", { name: "T", adapter: "tavily", apiKey });
      expect([r.status, JSON.stringify(r.data).includes(apiKey)]).toEqual([400, false]);
    }

    const bcasts: unknown[] = [];
    const unsub = f.hub.subscribe({ onCapabilities: (s) => bcasts.push(s) });
    const p1 = (await f.add(tav("T1"))).plans[0]!;
    const p2 = (await f.add(tav("T2", { apiKey: KB }))).plans[1]!;
    const all = await f.add({ name: "B1", adapter: "brave", apiKey: "bk1" });
    for (const [i, p] of all.plans.entries()) {
      expect((await f.testP(p)).status).toBe(200);
      expect(runM.mock.calls.at(-1)![0]).toMatchObject({ plan: { id: p.id }, apiKey: [KA, KB, "bk1"][i] });
    }

    const rate = (x: Record<string, unknown> = {}) => upErr({
      kind: "rate_limit", message: `Limit ${KA}`, upstreamStatus: 429,
      upstreamCode: "rate_limit_exceeded", parameter: "query", requestId: "r-429", retryable: true, ...x,
    });
    runM.mockReset().mockRejectedValueOnce(rate());
    const fl = await f.testP(p1);
    expect([fl.status, JSON.stringify(fl.data).includes(KA)]).toEqual([502, false]);
    expect(fl.data).toMatchObject({ code: "search_plan_failed", failure: { kind: "rate_limit", upstreamStatus: 429, requestId: "r-429" } });

    runM.mockRejectedValueOnce(rate({ upstreamCode: KA, requestId: KA, parameter: KA }));
    const lk = await f.testP<{ failure: Record<string, unknown> }>(p1);
    expect([lk.status, lk.data.failure.upstreamCode, lk.data.failure.requestId]).toEqual([502, undefined, undefined]);

    runM.mockResolvedValueOnce({ sources: [] });
    const em = await f.testP<{ result: { sources: unknown[] }; snapshot: SearchSnapshot }>(p1);
    expect([em.status, em.data.result.sources, em.data.snapshot.plans[0]!.status]).toEqual([200, [], "ready"]);

    runM.mockReset().mockImplementation(async ({ plan }) => ({ sources: plan.id === p1.id ? [] : [SRC] }));
    expect(await f.hub.search.search({ query: "d" })).toMatchObject({
      planId: p2.id, attempts: [{ planId: p1.id, failure: { kind: "no_results" } }, {}],
    });

    const dis = await f.add(ed(p1, { enabled: false }));
    expect((await api.post("/api/search/plans", ed(p1, { name: "s" }))).status).toBe(409);
    expect((await f.delP(p1)).status).toBe(409);
    expect((await f.ordP(dis.plans.map((p) => p.id), all.revision)).status).toBe(409);
    for (const ids of [[p1.id], [p1.id, p1.id], [p1.id, "x"]]) expect((await f.ordP(ids, dis.revision)).status).toBe(400);
    const badPlans = [
      { secret: KA }, { enabled: "true" }, { apiKey: 1 }, { baseUrl: "https://u:p@e.com" },
      { baseUrl: "https://e.com?t=1" }, { adapter: "native", providerId: "openai", modelId: "search-m" },
    ];
    for (const x of badPlans) expect((await api.post("/api/search/plans", { name: "B", adapter: "tavily", ...x })).status).toBe(400);

    const order = [p2.id, all.plans[2]!.id, p1.id];
    const reo = await f.ordP<SearchSnapshot>(order, dis.revision);
    const ws = await api.get<{ search: SearchSnapshot }>("/api/capabilities?clientId=s1");
    expect([reo.data.plans.map((p) => p.id), ws.data.search.plans.map((p) => p.id), bcasts.length > 0]).toEqual([order, order, true]);
    for (const v of [reo.data, ws.data, bcasts]) expect(JSON.stringify(v)).not.toMatch(new RegExp(`${KA}|${KB}|credentialRef`));
    unsub();

    const p1Cur = reo.data.plans.find((p) => p.id === p1.id)!;
    const moved = await f.add(ed(p1Cur, { enabled: true, baseUrl: "https://search.example.com" }));
    const mp = moved.plans.find((p) => p.id === p1.id)!;
    expect([mp.hasCredential, mp.status, (await f.testP(mp)).status]).toEqual([false, "needs_auth", 409]);
    expect(fs.existsSync(path.join(f.stateDir, "credentials.json"))).toBe(false);
    expect(fs.readFileSync(path.join(f.stateDir, "connection-vault.json"), "utf8")).not.toContain(KA);
    await f.close();

    const g = await httpHub(f.stateDir, { keepPreset: true });
    expect((await g.api.get<SearchSnapshot>("/api/search")).data.plans.map((p) => p.id)).toEqual(order);
    expect(g.hub.getSettingsView().blocks.model.value.defaultModel).toBe("main-m");
    for (const n of fs.readdirSync(f.stateDir).filter((x) => x.startsWith("kulo.sqlite"))) {
      const buf = fs.readFileSync(path.join(f.stateDir, n));
      expect(buf.includes(Buffer.from(KA)) || buf.includes(Buffer.from(KB))).toBe(false);
    }
  });

  it("runs Hub web_search without Worker Env and migrates native plans into model tools", async () => {
    const provs: CustomProviderConfig[] = [{
      id: "api-leg", name: "L", api: "openai-responses", baseUrl: "https://api.example.com/v1",
      models: [{ id: "leg-on" }, { id: "exp-off", nativeTools: { webSearch: false } }],
    }];
    const f = await httpHub(undefined, { customProviders: provs });
    const saved = await f.add(tav("Hub"));
    const ans = `参见 [API](${SRC.url})。`;
    f.scripted!.setHandlers({
      orchestrator: [
        toolTurn("web_search", { query: "docs" }),
        (ctx) => {
          const tr = ctx.messages.find((m) => m.role === "toolResult" && m.toolName === "web_search");
          expect(tr).toMatchObject({ isError: false });
          expect(JSON.stringify(tr)).toContain(SRC.url);
          return textTurn(ans);
        },
      ],
    });
    expect((await (await f.hub.sendUserMessage("搜索官方文档")).wait(BG)).status).toBe("done");
    await waitFor(async () => {
      const v = await f.hub.getTopicView("root");
      return !v.live.busy && v.messages.find((m) => m.text === ans);
    });
    expect(runM.mock.calls[0]![0]).toMatchObject({ plan: { id: saved.plans[0]!.id }, input: { query: "docs" } });

    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSearchDoc);
      for (const m of ["leg-on", "exp-off"]) {
        doc.plans[`old-${m}`] = {
          id: `old-${m}`, name: m, adapter: "native", providerId: "api-leg",
          modelId: m, enabled: true, revision: 1, status: "unverified", createdAt: 1, updatedAt: 1,
        };
        doc.order.push(`old-${m}`);
      }
      doc.revision++;
    }, BG);
    await f.close();

    const g = await httpHub(f.stateDir, { customProviders: provs });
    expect((await g.hub.getTopicView("root")).messages.find((m) => m.text === ans)).toMatchObject({ sources: [SRC] });
    const mods = g.hub.getSettingsView().blocks.model.value.customProviders!.find((p) => p.id === "api-leg")!.models;
    expect(mods.find((m) => m.id === "leg-on")?.nativeTools).toEqual({ webSearch: true });
    expect(mods.find((m) => m.id === "exp-off")?.nativeTools).toEqual({ webSearch: false });
    expect((await g.api.get<SearchSnapshot>("/api/search")).data.plans.every((p) => p.adapter !== ("native" as string))).toBe(true);
  });
});

describe("KuloSearch resilience, fetch isolation & legacy migrations", () => {
  it("enforces fixed URLs, env migration, abort/timeouts, race guards, failure kinds & fetch isolation", async () => {
    stubEnv({ KULO_SEARCH_API_KEY: "tvly-env-mig" });
    const f = await svc();
    const S = f.service;
    const ep = (await S.snapshot()).plans[0]!;
    const docTxt = JSON.stringify(await f.harness.snapshot(KuloSearchDoc, BG));
    expect([ep.adapter, ep.hasCredential, docTxt.includes("tvly-env-mig")]).toEqual(["tavily", true, false]);
    await S.remove(ep.id, ep.revision);
    await S.initialize();
    expect((await S.snapshot()).plans).toEqual([]);
    stubEnv({ KULO_SEARCH_API_KEY: "" });

    const badUrls = [
      ["brave", "https://priv.example"], ["brave", "https://api.search.brave.com/x"], ["brave", "http://api.search.brave.com"],
      ["duckduckgo", "https://priv.example"], ["duckduckgo", "https://duckduckgo.com/x"],
    ] as const;
    for (const [adapter, baseUrl] of badUrls) {
      await rej(S.configure({ name: "B", adapter, baseUrl, ...(adapter === "brave" ? { apiKey: KA } : {}) }), { status: 400, code: "invalid_search_url" });
    }
    await rej(S.search({ query: "q" }), { code: "search_not_configured" });
    const badIn = [{ query: " " }, { query: "ok", maxResults: 0 }, { query: "ok", includeDomains: ["https://x.com"] }, { query: "ok", timeRange: "decade" }];
    for (const raw of badIn) await rej(S.search(raw as WebSearchInput), { status: 400 });

    const d1 = await S.configure({ name: "D1", adapter: "duckduckgo" });
    const d2 = await S.configure({ name: "D2", adapter: "duckduckgo" });
    await rej(S.configure({ name: "B", adapter: "duckduckgo", apiKey: KA }), { status: 400 });
    await S.remove(d1.id, d1.revision);
    await S.remove(d2.id, d2.revision);

    await S.configure({ name: "NK", adapter: "brave" });
    const t1 = await S.configure(tav("E"));
    const t2 = await S.configure(tav("W", { apiKey: KB }));
    const ren = await S.configure({ name: "R", adapter: "tavily", id: t1.id, expectedRevision: t1.revision, apiKey: "" });
    runM.mockResolvedValueOnce({ answer: "U", sources: [] }).mockResolvedValueOnce({ sources: [SRC] });
    const res = await S.search({ query: "q" });
    expect([res.planId, res.attempts.length, runM.mock.calls[0]![0].apiKey]).toEqual([t2.id, 3, KA]);

    runM.mockReset().mockResolvedValueOnce({ sources: [] }).mockRejectedValueOnce(upErr({ kind: "network", message: "u", retryable: true }));
    expect(await S.search({ query: "r" })).toMatchObject({ planId: ren.id, sources: [] });
    runM.mockReset().mockResolvedValue({ sources: [SRC] })
      .mockRejectedValueOnce(upErr({ kind: "auth", message: "d", upstreamStatus: 401, retryable: false }))
      .mockRejectedValueOnce(upErr({ kind: "rate_limit", message: "d", upstreamStatus: 429, requestId: "r1", retryable: true }));
    await rej(S.search({ query: "q" }), { status: 502, code: "search_all_failed", failure: { kind: "rate_limit", upstreamStatus: 429 } });

    const hang = () => {
      const s = Promise.withResolvers<void>();
      const fin = Promise.withResolvers<{ sources: typeof SRC[] }>();
      runM.mockImplementationOnce(async () => {
        s.resolve();
        return fin.promise;
      });
      return { started: s.promise, fin };
    };
    const h1 = hang();
    const ac = new AbortController();
    const pAb = S.search({ query: "q" }, ac.signal);
    await h1.started;
    ac.abort();
    await rej(pAb, { name: "AbortError" });

    const h2 = hang();
    const pInf = S.search({ query: "q" });
    await h2.started;
    const rep = await S.configure(tav("Rep", { id: t1.id, expectedRevision: ren.revision, apiKey: KB }));
    h2.fin.resolve({ sources: [SRC] });
    await pInf;
    expect((await S.snapshot()).plans.find((p) => p.id === t1.id)).toMatchObject({ revision: rep.revision, status: "unverified" });

    const h3 = hang();
    const pOld = S.test(t1.id, rep.revision).catch((e) => e);
    await h3.started;
    await S.test(t1.id, rep.revision);
    const okSnap = await S.snapshot();
    h3.fin.reject(upErr({ kind: "network", message: "old", retryable: true }));
    await pOld;
    expect(await S.snapshot()).toEqual(okSnap);

    runM.mockRejectedValueOnce(upErr({ kind: "network", message: "n", retryable: true }));
    await rej(S.test(t1.id, rep.revision), { failure: { kind: "network" } });
    const badSnap = await S.snapshot();
    await S.test(t1.id, rep.revision);
    const recSnap = await S.snapshot();
    expect([recSnap.revision, recSnap.healthRevision! > badSnap.healthRevision!]).toEqual([badSnap.revision, true]);

    const kinds = [
      ["auth", 401, "invalid_api_key", false], ["quota", 429, "insufficient_quota", false],
      ["rate_limit", 429, "rate_limit_exceeded", true], ["invalid_request", 400, "invalid_parameter", false],
      ["unsupported_tool", 400, "unsupported_tool", false], ["upstream", 503, "service_unavailable", true],
    ] as const;
    for (const [kind, upstreamStatus, upstreamCode, retryable] of kinds) {
      runM.mockRejectedValueOnce(upErr({ kind, message: `E ${KA}`, upstreamStatus, upstreamCode, retryable }));
      const e = await S.test(t1.id, rep.revision).catch((x) => x);
      expect(e).toMatchObject({ status: 502, failure: { kind, upstreamStatus, upstreamCode, retryable } });
    }
    const nk = await S.configure({ name: "NK2", adapter: "tavily" });
    const miss = await S.test(nk.id, nk.revision).catch((x) => x);
    expect([miss.status, miss.failure.kind, miss.failure.upstreamStatus]).toEqual([409, "auth", undefined]);

    const f2 = await svc({ attemptTimeoutMs: 15, timeoutMs: 1000 });
    await f2.service.configure(tav());
    const bk = await f2.service.configure(tav("B"));
    runM.mockImplementationOnce(async () => new Promise(() => {}));
    expect(await f2.service.search({ query: "q" })).toMatchObject({ planId: bk.id, attempts: [{ failure: { kind: "timeout" } }, {}] });

    const f3 = await svc({ attemptTimeoutMs: 2000, timeoutMs: 15 });
    await f3.service.configure(tav());
    await f3.service.configure(tav("B"));
    runM.mockReset().mockImplementationOnce(async () => new Promise(() => {}));
    await rej(f3.service.search({ query: "q" }), { status: 504, failure: { kind: "timeout" } });

    const svcT = vi.fn() as unknown as typeof fetch;
    const pageT = vi.fn() as unknown as typeof fetch;
    const ff = await svc({ fetch: svcT });
    await ff.service.configure(tav("Off", { enabled: false }));
    await ff.service.configure(tav("One"));
    await ff.service.configure(tav("Two", { apiKey: KB }));
    fetchM.mockRejectedValueOnce(new Error(`Q ${KA}`))
      .mockResolvedValueOnce({ url: SRC.url, title: SRC.title, content: "Ext", truncated: false, sources: [SRC] });
    expect((await ff.service.fetch(SRC.url)).content).toBe("Ext");
    expect(fetchM.mock.calls.map(([r]) => r.apiKey)).toEqual([KA, KB]);
    fetchM.mockReset().mockResolvedValue(undefined);
    expect((await ff.service.fetch(SRC.url)).content).toBe("Full");
    expect([pageM.mock.calls[0]![0].fetch, pageM.mock.calls[0]![0].tavily]).toEqual([undefined, undefined]);
    const fp = await svc({ preservePreset: true, fetch: svcT, pageFetch: pageT });
    await fp.service.fetch(SRC.url);
    expect([fetchM.mock.calls.at(-1)![0].fetch, pageM.mock.calls.at(-1)![0].fetch]).toEqual([svcT, pageT]);
  });

  it("migrates legacy HTTP/custom transports and native plan groups safely", async () => {
    const f = await runLegacy([
      { id: "old-t", adapter: "tavily", baseUrl: "https://api.tavily.com", apiKey: KA },
      { id: "old-b", adapter: "brave", baseUrl: "https://api.search.brave.com", apiKey: KB },
    ]);
    expect((await f.service.snapshot()).plans[0]).toMatchObject({ baseUrl: "https://mcp.tavily.com/mcp", hasCredential: false, status: "needs_auth" });
    expect(await f.credentials.read("search:old-t")).toMatchObject({ key: KA, env: { KULO_API_KEY_ORIGIN: "https://api.tavily.com" } });
    await rej(f.service.test("old-t", 8), { status: 409, failure: { kind: "auth" } });
    const tUrl = "https://mcp.tavily.com/mcp";
    const k = await f.service.configure({ id: "old-t", expectedRevision: 8, name: "W", adapter: "tavily", baseUrl: tUrl, apiKey: "" });
    const rp = await f.service.configure({ id: "old-t", expectedRevision: k.revision, name: "OK", adapter: "tavily", baseUrl: tUrl, apiKey: KB });
    expect([k.hasCredential, rp.hasCredential, await f.credentials.read("search:old-t")]).toEqual([false, true, undefined]);

    for (const u of ["https://custom.example/api", "https://api.tavily.com.evil.example", "https://api.tavily.com/v1"]) {
      const fc = await runLegacy([{ id: "c", adapter: "tavily", baseUrl: u, apiKey: KA }]);
      await rej(fc.service.test("c", 8), { status: 409 });
    }
    const fixedCases: Array<[Seed, Partial<SearchPlanInput>, string]> = [
      [{ id: "cb", adapter: "brave", baseUrl: "https://priv.example", apiKey: KA }, { baseUrl: "https://api.search.brave.com", apiKey: KB }, "https://api.search.brave.com"],
      [{ id: "cb", adapter: "brave", baseUrl: "https://priv.example", apiKey: KA, tv: 1 }, { baseUrl: "https://api.search.brave.com", apiKey: KB }, "https://api.search.brave.com"],
      [{ id: "cd", adapter: "duckduckgo", baseUrl: "https://priv.example", tv: 1 }, {}, "https://duckduckgo.com"],
    ];
    for (const [seed, patch, expUrl] of fixedCases) {
      const fx = await runLegacy([seed]);
      const p = (await fx.service.snapshot()).plans.find((x) => x.id === seed.id)!;
      await rej(fx.service.test(p.id, p.revision), { status: 409 });
      const upd = await fx.service.configure({ id: p.id, expectedRevision: p.revision, name: p.name, adapter: seed.adapter, ...patch });
      if (seed.apiKey) expect(await fx.credentials.read(`search:${seed.id}`)).toBeUndefined();
      await fx.service.test(p.id, upd.revision);
      expect(runM.mock.calls.at(-1)![0].plan.baseUrl).toBe(expUrl);
    }

    for (const firstOn of [false, true]) {
      const mig = vi.fn(async () => true);
      await runLegacy([
        { id: "n1", adapter: "native", providerId: "google", modelId: "m", enabled: firstOn },
        { id: "n2", adapter: "native", providerId: "google", modelId: "m", enabled: !firstOn },
      ], { migrateNativePlan: mig });
      expect(mig).toHaveBeenCalledExactlyOnceWith({ providerId: "google", modelId: "m", enabled: true });
    }
    let avail = false;
    const pMig = vi.fn(async () => avail);
    const fp = await runLegacy([
      { id: "p-off", adapter: "native", providerId: "google", modelId: "m", enabled: false },
      { id: "p-on", adapter: "native", providerId: "google", modelId: "m", enabled: true },
    ], { sqlite: true, preservePreset: true, migrateNativePlan: pMig });
    expect((await fp.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations).toEqual(["p-off", "p-on"]);
    await fp.close();
    avail = true;
    const fp2 = await svc({ dir: fp.dir, preservePreset: true, migrateNativePlan: pMig });
    expect((await fp2.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations).toEqual([]);

    const fOnce = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValue(undefined);
    const ff = await runLegacy([{ id: "n", adapter: "native", providerId: "anthropic", modelId: "c", enabled: false }], { initialize: false, migrateNativePlan: fOnce });
    await expect(ff.service.initialize()).rejects.toThrow("blocked");
    await ff.service.initialize();
    const fNoCb = await runLegacy([{ id: "n", adapter: "native", providerId: "google", modelId: "g" }], { initialize: false });
    await rej(fNoCb.service.initialize(), { code: "search_native_migration_required" });
    const fSt = await runLegacy([{ id: "pn", adapter: "native", providerId: "google", modelId: "m" }], {
      initialize: false, migrateNativePlan: vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("disk")),
    });
    await fSt.service.initialize();
    await expect(fSt.service.initialize()).rejects.toThrow("disk");
    expect((await fSt.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations).toEqual(["pn"]);
  });
});
