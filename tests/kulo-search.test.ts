import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, type Conversation, type EntryRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { CustomProviderConfig, SearchFailure, SearchPlanInput, SearchPlanView, SearchSnapshot, WebSearchInput, WebSource } from "@kulo/protocol";
import { extractDisplayMessages as disp } from "../packages/hub/src/hub.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import {
  KuloSearch, KuloSearchDoc, SearchError, SearchEvidenceHistory,
  createWebSearchTool, loadSearchEvidencePrefix as loadPref,
} from "../packages/hub/src/search.js";
import { fetchSearchPageAdapter as fetchAd, runSearchAdapter as runAd } from "../packages/hub/src/search-adapters.js";
import * as mcp from "../packages/hub/src/search-mcp.js";
import type { SearchMcpResult, SearchMcpSession } from "../packages/hub/src/search-mcp.js";
import { sanitizeSearchSources as sanitize, selectCitedSources as cited } from "../packages/hub/src/search-sources.js";
import { fetchWebPage } from "../packages/hub/src/web-content.js";
import { startSearchMcpFixture } from "../packages/hub/test/search-mcp-fixture.js";
import { makeApiKeyCred } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture, sendAndWait, textTurn, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { autoCleanup, createDeferred, registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const real = vi.hoisted(() => ({
  run: undefined as unknown as typeof runAd,
  fetchPage: undefined as unknown as typeof fetchAd,
}));
vi.mock("../packages/hub/src/search-adapters.js", async (o) => {
  const actual = await o<typeof import("../packages/hub/src/search-adapters.js")>();
  real.run = actual.runSearchAdapter;
  real.fetchPage = actual.fetchSearchPageAdapter;
  return { ...actual, runSearchAdapter: vi.fn(), fetchSearchPageAdapter: vi.fn() };
});
vi.mock("../packages/hub/src/web-content.js", async (o) => ({
  ...await o<typeof import("../packages/hub/src/web-content.js")>(), fetchWebPage: vi.fn(),
}));

const NODE = "search-http-worker-token";
const KA = "tvly-key-primary";
const KB = "tvly-key-secondary";
const EX = "https://example.com";
const DOCS = `${EX}/docs`;
const PAGE = `${EX}/page`;
const BRV_URL = "https://api.search.brave.com";
const TAV_MCP = "https://mcp.tavily.com/mcp";
const API_S = "/api/search";
const PLANS_URL = `${API_S}/plans`;
const SRC: WebSource = { id: "source-docs", title: "Docs", url: DOCS, snippet: "Doc." };
const runM = vi.mocked(runAd);
const fetchM = vi.mocked(fetchAd);
const pageM = vi.mocked(fetchWebPage);
const str = (v: unknown) => JSON.stringify(v);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const rejT = (p: Promise<unknown>, msg: string) => expect(p).rejects.toThrow(msg);
const runSeq = async <T>(xs: readonly T[], fn: (x: T, i: number) => Promise<unknown>) => {
  for (let i = 0; i < xs.length; i++) {
    await fn(xs[i]!, i);
  }
};
const fail = (m: string): never => {
  throw new Error(m);
};
const tav = (name = "T1", x: Partial<SearchPlanInput> = {}): SearchPlanInput => ({ name, adapter: "tavily", apiKey: KA, ...x });
const upErr = (failure: SearchFailure) => Object.assign(new Error(`Echo ${KA}`), { failure });
const ed = (p: SearchPlanView, x: Partial<SearchPlanInput> = {}): SearchPlanInput => ({
  id: p.id, expectedRevision: p.revision, name: p.name, adapter: p.adapter,
  enabled: p.enabled, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), ...x,
});
const mkP = (adapter: SearchPlanView["adapter"], baseUrl?: string): SearchPlanView => ({
  id: "s1", name: "S", adapter, enabled: true, hasCredential: false,
  revision: 1, status: "unverified", createdAt: 1, updatedAt: 1, ...(baseUrl ? { baseUrl } : {}),
});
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
  const close = autoCleanup(() => harness.close(BG));
  const credentials = new FileCredentialStore(path.join(dir, "credentials.json"));
  const service = new KuloSearch({ harness, credentials, ...opts });
  if (opts.initialize !== false) {
    await service.initialize();
    const exa = !opts.preservePreset ? (await service.snapshot()).plans.find((p) => p.adapter === "exa") : undefined;
    exa && await service.remove(exa.id, exa.revision);
  }
  return { dir, harness, credentials, service, close };
}

type Seed = {
  id: string; adapter: "tavily" | "brave" | "duckduckgo" | "native";
  baseUrl?: string; apiKey?: string; providerId?: string; modelId?: string; enabled?: boolean; tv?: number;
};
async function runLegacy(seeds: Seed | Seed[], opts: Parameters<typeof svc>[0] = {}) {
  const f = await svc({ initialize: false, ...opts });
  await runSeq(Array.isArray(seeds) ? seeds : [seeds], async (s) => {
    const origin = s.baseUrl ? new URL(s.baseUrl).origin : undefined;
    const ref = s.apiKey ? `search:${s.id}` : undefined;
    ref && await f.credentials.modify(ref, async () => makeApiKeyCred(s.apiKey!, { KULO_API_KEY_ORIGIN: origin! }));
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
  });
  opts.initialize !== false && await f.service.initialize();
  return f;
}

async function httpHub(stateDir?: string, opts: { keepPreset?: boolean; customProviders?: CustomProviderConfig[] } = {}) {
  const f = await createHubFixture({
    prefix: "kulo-s-http-", http: true,
    scripted: { provider: "openai", models: [{ id: "main-m" }, { id: "search-m" }] },
    config: {
      ...(stateDir ? { stateDir } : {}), envTokens: { node: NODE }, workerEnvIds: ["node"], enableLocalEnv: false,
      model: { defaultProvider: "openai", defaultModel: "main-m", apiKey: "", ...(opts.customProviders ? { customProviders: opts.customProviders } : {}) },
    },
  });
  !stateDir && !opts.keepPreset && await runSeq((await f.hub.search.snapshot()).plans, (p) => f.hub.search.remove(p.id, p.revision));
  const api = f.api!;
  const add = async (inp: SearchPlanInput) => {
    const r = await api.post<SearchSnapshot>(PLANS_URL, inp);
    is(r.status, 200);
    return r.data;
  };
  const testP = <T = unknown>(p: SearchPlanView) => api.post<T>(`${PLANS_URL}/${p.id}/test`, { expectedRevision: p.revision });
  const delP = <T = unknown>(p: SearchPlanView) => api.del<T>(`${PLANS_URL}/${p.id}?expectedRevision=${p.revision}`);
  const ordP = <T = unknown>(ids: string[], expectedRevision: number) => api.patch<T>(`${API_S}/order`, { ids, expectedRevision });
  return { ...f, api, add, testP, delP, ordP };
}

describe("search management HTTP & Hub integration", () => {
  it("handles Exa preset, auth guards, CRUD/order/conflicts, redaction, fallback & restart", async () => {
    const f = await httpHub(undefined, { keepPreset: true });
    const { api } = f;
    const preset = (await api.get<SearchSnapshot>(API_S)).data.plans[0]!;
    mo(preset, { adapter: "exa", enabled: true, baseUrl: "https://mcp.exa.ai/mcp" });
    is((await f.testP(preset)).status, 200);
    mo(runM.mock.calls[0]![0], { plan: { adapter: "exa" }, apiKey: undefined });
    eq((await f.delP<SearchSnapshot>(preset)).data.plans, []);

    const routes: Array<[string, string, unknown?]> = [
      ["GET", API_S], ["POST", PLANS_URL, { name: "T", adapter: "tavily" }],
      ["PATCH", `${API_S}/order`, { ids: [], expectedRevision: 0 }],
      ["DELETE", `${PLANS_URL}/m?expectedRevision=1`], ["POST", `${PLANS_URL}/m/test`, { expectedRevision: 1 }],
    ];
    await runSeq([null, NODE], (t) => runSeq(routes, async ([m, r, body]) => is((await api.request(m, r, { body, token: t })).status, 401)));
    await runSeq([ADMIN, NODE], async (apiKey) => {
      const r = await api.post(PLANS_URL, { name: "T", adapter: "tavily", apiKey });
      eq([r.status, str(r.data).includes(apiKey)], [400, false]);
    });

    const bcasts: unknown[] = [];
    const unsub = f.hub.subscribe({ onCapabilities: (s) => bcasts.push(s) });
    const p1 = (await f.add(tav("T1"))).plans[0]!;
    const p2 = (await f.add(tav("T2", { apiKey: KB }))).plans[1]!;
    const all = await f.add({ name: "B1", adapter: "brave", apiKey: "bk1" });
    await runSeq(all.plans, async (p, i) => {
      is((await f.testP(p)).status, 200);
      mo(runM.mock.calls.at(-1)![0], { plan: { id: p.id }, apiKey: [KA, KB, "bk1"][i] });
    });

    const rate = (x: Record<string, unknown> = {}) => upErr({
      kind: "rate_limit", message: `Limit ${KA}`, upstreamStatus: 429,
      upstreamCode: "rate_limit_exceeded", parameter: "query", requestId: "r-429", retryable: true, ...x,
    });
    runM.mockReset().mockRejectedValueOnce(rate());
    const fl = await f.testP(p1);
    eq([fl.status, str(fl.data).includes(KA)], [502, false]);
    mo(fl.data, { code: "search_plan_failed", failure: { kind: "rate_limit", upstreamStatus: 429, requestId: "r-429" } });

    runM.mockRejectedValueOnce(rate({ upstreamCode: KA, requestId: KA, parameter: KA }));
    const lk = await f.testP<{ failure: Record<string, unknown> }>(p1);
    eq([lk.status, lk.data.failure.upstreamCode, lk.data.failure.requestId], [502, undefined, undefined]);

    runM.mockResolvedValueOnce({ sources: [] });
    const em = await f.testP<{ result: { sources: unknown[] }; snapshot: SearchSnapshot }>(p1);
    eq([em.status, em.data.result.sources, em.data.snapshot.plans[0]!.status], [200, [], "ready"]);

    runM.mockReset().mockImplementation(async ({ plan }) => ({ sources: plan.id === p1.id ? [] : [SRC] }));
    mo(await f.hub.search.search({ query: "d" }), { planId: p2.id, attempts: [{ planId: p1.id, failure: { kind: "no_results" } }, {}] });

    const dis = await f.add(ed(p1, { enabled: false }));
    eq([
      (await api.post(PLANS_URL, ed(p1, { name: "s" }))).status, (await f.delP(p1)).status,
      (await f.ordP(dis.plans.map((p) => p.id), all.revision)).status,
    ], [409, 409, 409]);
    await runSeq([[p1.id], [p1.id, p1.id], [p1.id, "x"]], async (ids) => is((await f.ordP(ids, dis.revision)).status, 400));
    await runSeq([
      { secret: KA }, { enabled: "true" }, { apiKey: 1 }, { baseUrl: "https://u:p@e.com" },
      { baseUrl: "https://e.com?t=1" }, { adapter: "native", providerId: "openai", modelId: "search-m" },
    ], async (x) => is((await api.post(PLANS_URL, { name: "B", adapter: "tavily", ...x })).status, 400));

    const order = [p2.id, all.plans[2]!.id, p1.id];
    const reo = await f.ordP<SearchSnapshot>(order, dis.revision);
    const ws = await api.get<{ search: SearchSnapshot }>("/api/capabilities?clientId=s1");
    eq([reo.data.plans.map((p) => p.id), ws.data.search.plans.map((p) => p.id), bcasts.length > 0], [order, order, true]);
    [reo.data, ws.data, bcasts].forEach((v) => expect(str(v)).not.toMatch(new RegExp(`${KA}|${KB}|credentialRef`)));
    unsub();

    const p1Cur = reo.data.plans.find((p) => p.id === p1.id)!;
    const mp = (await f.add(ed(p1Cur, { enabled: true, baseUrl: "https://search.example.com" }))).plans.find((p) => p.id === p1.id)!;
    eq([mp.hasCredential, mp.status, (await f.testP(mp)).status], [false, "needs_auth", 409]);
    eq([
      fs.existsSync(path.join(f.stateDir, "credentials.json")),
      fs.readFileSync(path.join(f.stateDir, "connection-vault.json"), "utf8").includes(KA),
    ], [false, false]);
    await f.close();

    const g = await httpHub(f.stateDir, { keepPreset: true });
    eq([(await g.api.get<SearchSnapshot>(API_S)).data.plans.map((p) => p.id), g.hub.getSettingsView().blocks.model.value.defaultModel],
      [order, "main-m"]);
    fs.readdirSync(f.stateDir).filter((x) => x.startsWith("kulo.sqlite")).forEach((n) => {
      const buf = fs.readFileSync(path.join(f.stateDir, n));
      is(buf.includes(Buffer.from(KA)) || buf.includes(Buffer.from(KB)), false);
    });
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
          mo(tr, { isError: false });
          expect(str(tr)).toContain(SRC.url);
          return textTurn(ans);
        },
      ],
    });
    is((await sendAndWait(f.hub, "搜索官方文档")).status, "done");
    await waitForTopicSettled(f.hub, "root", (v) => v.messages.some((m) => m.text === ans));
    mo(runM.mock.calls[0]![0], { plan: { id: saved.plans[0]!.id }, input: { query: "docs" } });

    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSearchDoc);
      ["leg-on", "exp-off"].forEach((m) => {
        doc.plans[`old-${m}`] = {
          id: `old-${m}`, name: m, adapter: "native", providerId: "api-leg",
          modelId: m, enabled: true, revision: 1, status: "unverified", createdAt: 1, updatedAt: 1,
        };
        doc.order.push(`old-${m}`);
      });
      doc.revision++;
    }, BG);
    await f.close();

    const g = await httpHub(f.stateDir, { customProviders: provs });
    mo((await g.hub.getTopicView("root")).messages.find((m) => m.text === ans), { sources: [SRC] });
    const mods = g.hub.getSettingsView().blocks.model.value.customProviders!.find((p) => p.id === "api-leg")!.models;
    eq([mods.find((m) => m.id === "leg-on")?.nativeTools, mods.find((m) => m.id === "exp-off")?.nativeTools],
      [{ webSearch: true }, { webSearch: false }]);
    is((await g.api.get<SearchSnapshot>(API_S)).data.plans.every((p) => p.adapter !== ("native" as string)), true);
  });
});

describe("KuloSearch resilience, fetch isolation & legacy migrations", () => {
  it("enforces fixed URLs, env migration, abort/timeouts, race guards, failure kinds & fetch isolation", async () => {
    stubEnv({ KULO_SEARCH_API_KEY: "tvly-env-mig" });
    const f = await svc();
    const S = f.service;
    const cfg = S.configure.bind(S);
    const ep = (await S.snapshot()).plans[0]!;
    eq([ep.adapter, ep.hasCredential, str(await f.harness.snapshot(KuloSearchDoc, BG)).includes("tvly-env-mig")],
      ["tavily", true, false]);
    await S.remove(ep.id, ep.revision);
    await S.initialize();
    eq((await S.snapshot()).plans, []);
    stubEnv({ KULO_SEARCH_API_KEY: "" });

    await runSeq([
      ["brave", "https://priv.example"], ["brave", `${BRV_URL}/x`], ["brave", "http://api.search.brave.com"],
      ["duckduckgo", "https://priv.example"], ["duckduckgo", "https://duckduckgo.com/x"],
    ] as const, ([adapter, baseUrl]) => rej(cfg({ name: "B", adapter, baseUrl, ...(adapter === "brave" ? { apiKey: KA } : {}) }), { status: 400, code: "invalid_search_url" }));
    await rej(S.search({ query: "q" }), { code: "search_not_configured" });
    await runSeq([{ query: " " }, { query: "ok", maxResults: 0 }, { query: "ok", includeDomains: ["https://x.com"] }, { query: "ok", timeRange: "decade" }],
      (raw) => rej(S.search(raw as WebSearchInput), { status: 400 }));

    const [d1, d2] = [await cfg({ name: "D1", adapter: "duckduckgo" }), await cfg({ name: "D2", adapter: "duckduckgo" })];
    await rej(cfg({ name: "B", adapter: "duckduckgo", apiKey: KA }), { status: 400 });
    await runSeq([d1, d2], (d) => S.remove(d.id, d.revision));

    await cfg({ name: "NK", adapter: "brave" });
    const t1 = await cfg(tav("E"));
    const t2 = await cfg(tav("W", { apiKey: KB }));
    const ren = await cfg({ name: "R", adapter: "tavily", id: t1.id, expectedRevision: t1.revision, apiKey: "" });
    runM.mockResolvedValueOnce({ answer: "U", sources: [] }).mockResolvedValueOnce({ sources: [SRC] });
    const res = await S.search({ query: "q" });
    eq([res.planId, res.attempts.length, runM.mock.calls[0]![0].apiKey], [t2.id, 3, KA]);

    runM.mockReset().mockResolvedValueOnce({ sources: [] }).mockRejectedValueOnce(upErr({ kind: "network", message: "u", retryable: true }));
    mo(await S.search({ query: "r" }), { planId: ren.id, sources: [] });
    runM.mockReset().mockResolvedValue({ sources: [SRC] })
      .mockRejectedValueOnce(upErr({ kind: "auth", message: "d", upstreamStatus: 401, retryable: false }))
      .mockRejectedValueOnce(upErr({ kind: "rate_limit", message: "d", upstreamStatus: 429, requestId: "r1", retryable: true }));
    await rej(S.search({ query: "q" }), { status: 502, code: "search_all_failed", failure: { kind: "rate_limit", upstreamStatus: 429 } });

    const hang = () => {
      const [s, fin] = [createDeferred(), createDeferred<{ sources: WebSource[] }>()];
      runM.mockImplementationOnce(async () => (s.resolve(), fin.promise));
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
    const rep = await cfg(tav("Rep", { id: t1.id, expectedRevision: ren.revision, apiKey: KB }));
    h2.fin.resolve({ sources: [SRC] });
    await pInf;
    mo((await S.snapshot()).plans.find((p) => p.id === t1.id), { revision: rep.revision, status: "unverified" });

    const h3 = hang();
    const pOld = S.test(t1.id, rep.revision).catch((e) => e);
    await h3.started;
    await S.test(t1.id, rep.revision);
    const okSnap = await S.snapshot();
    h3.fin.reject(upErr({ kind: "network", message: "old", retryable: true }));
    await pOld;
    eq(await S.snapshot(), okSnap);

    runM.mockRejectedValueOnce(upErr({ kind: "network", message: "n", retryable: true }));
    await rej(S.test(t1.id, rep.revision), { failure: { kind: "network" } });
    const badSnap = await S.snapshot();
    await S.test(t1.id, rep.revision);
    const recSnap = await S.snapshot();
    eq([recSnap.revision, recSnap.healthRevision! > badSnap.healthRevision!], [badSnap.revision, true]);

    await runSeq([
      ["auth", 401, "invalid_api_key", false], ["quota", 429, "insufficient_quota", false],
      ["rate_limit", 429, "rate_limit_exceeded", true], ["invalid_request", 400, "invalid_parameter", false],
      ["unsupported_tool", 400, "unsupported_tool", false], ["upstream", 503, "service_unavailable", true],
    ] as const, ([kind, upstreamStatus, upstreamCode, retryable]) => (
      runM.mockRejectedValueOnce(upErr({ kind, message: `E ${KA}`, upstreamStatus, upstreamCode, retryable })),
      rej(S.test(t1.id, rep.revision), { status: 502, failure: { kind, upstreamStatus, upstreamCode, retryable } })
    ));
    const nk = await cfg({ name: "NK2", adapter: "tavily" });
    const miss = await S.test(nk.id, nk.revision).catch((x) => x);
    eq([miss.status, miss.failure.kind, miss.failure.upstreamStatus], [409, "auth", undefined]);

    const runTo = async (attemptTimeoutMs: number, timeoutMs: number) => {
      const fx = await svc({ attemptTimeoutMs, timeoutMs });
      await fx.service.configure(tav());
      const bk = await fx.service.configure(tav("B"));
      runM.mockImplementationOnce(async () => new Promise(() => {}));
      return { fx, bk };
    };
    const { fx: f2, bk } = await runTo(15, 1000);
    mo(await f2.service.search({ query: "q" }), { planId: bk.id, attempts: [{ failure: { kind: "timeout" } }, {}] });
    runM.mockReset();
    const { fx: f3 } = await runTo(2000, 15);
    await rej(f3.service.search({ query: "q" }), { status: 504, failure: { kind: "timeout" } });

    const svcT = vi.fn() as unknown as typeof fetch;
    const pageT = vi.fn() as unknown as typeof fetch;
    const ff = await svc({ fetch: svcT });
    await runSeq([tav("Off", { enabled: false }), tav("One"), tav("Two", { apiKey: KB })], (p) => ff.service.configure(p));
    fetchM.mockRejectedValueOnce(new Error(`Q ${KA}`))
      .mockResolvedValueOnce({ url: SRC.url, title: SRC.title, content: "Ext", truncated: false, sources: [SRC] });
    eq([(await ff.service.fetch(SRC.url)).content, fetchM.mock.calls.map(([r]) => r.apiKey)], ["Ext", [KA, KB]]);
    fetchM.mockReset().mockResolvedValue(undefined);
    eq([(await ff.service.fetch(SRC.url)).content, pageM.mock.calls[0]![0].fetch, pageM.mock.calls[0]![0].tavily],
      ["Full", undefined, undefined]);
    const fp = await svc({ preservePreset: true, fetch: svcT, pageFetch: pageT });
    await fp.service.fetch(SRC.url);
    eq([fetchM.mock.calls.at(-1)![0].fetch, pageM.mock.calls.at(-1)![0].fetch], [svcT, pageT]);
  });

  it("migrates legacy HTTP/custom transports and native plan groups safely", async () => {
    const f = await runLegacy([
      { id: "old-t", adapter: "tavily", baseUrl: "https://api.tavily.com", apiKey: KA },
      { id: "old-b", adapter: "brave", baseUrl: BRV_URL, apiKey: KB },
    ]);
    mo((await f.service.snapshot()).plans[0], { baseUrl: TAV_MCP, hasCredential: false, status: "needs_auth" });
    mo(await f.credentials.read("search:old-t"), { key: KA, env: { KULO_API_KEY_ORIGIN: "https://api.tavily.com" } });
    await rej(f.service.test("old-t", 8), { status: 409, failure: { kind: "auth" } });
    const oldT = (expectedRevision: number, name: string, apiKey: string) =>
      f.service.configure({ id: "old-t", expectedRevision, name, adapter: "tavily", baseUrl: TAV_MCP, apiKey });
    const k = await oldT(8, "W", "");
    const rp = await oldT(k.revision, "OK", KB);
    eq([k.hasCredential, rp.hasCredential, await f.credentials.read("search:old-t")], [false, true, undefined]);

    await runSeq(["https://custom.example/api", "https://api.tavily.com.evil.example", "https://api.tavily.com/v1"], async (u) => {
      const fc = await runLegacy({ id: "c", adapter: "tavily", baseUrl: u, apiKey: KA });
      await rej(fc.service.test("c", 8), { status: 409 });
    });
    await runSeq([
      [{ id: "cb", adapter: "brave", baseUrl: "https://priv.example", apiKey: KA }, { baseUrl: BRV_URL, apiKey: KB }, BRV_URL],
      [{ id: "cb", adapter: "brave", baseUrl: "https://priv.example", apiKey: KA, tv: 1 }, { baseUrl: BRV_URL, apiKey: KB }, BRV_URL],
      [{ id: "cd", adapter: "duckduckgo", baseUrl: "https://priv.example", tv: 1 }, {}, "https://duckduckgo.com"],
    ] as Array<[Seed, Partial<SearchPlanInput>, string]>, async ([seed, patch, expUrl]) => {
      const fx = await runLegacy(seed);
      const p = (await fx.service.snapshot()).plans.find((x) => x.id === seed.id)!;
      await rej(fx.service.test(p.id, p.revision), { status: 409 });
      const upd = await fx.service.configure({ id: p.id, expectedRevision: p.revision, name: p.name, adapter: seed.adapter, ...patch });
      seed.apiKey && is(await fx.credentials.read(`search:${seed.id}`), undefined);
      await fx.service.test(p.id, upd.revision);
      is(runM.mock.calls.at(-1)![0].plan.baseUrl, expUrl);
    });

    const nat = (id: string, providerId = "google", modelId = "m", enabled = true): Seed =>
      ({ id, adapter: "native", providerId, modelId, enabled });
    await runSeq([false, true], async (firstOn) => {
      const mig = vi.fn(async () => true);
      await runLegacy([nat("n1", "google", "m", firstOn), nat("n2", "google", "m", !firstOn)], { migrateNativePlan: mig });
      expect(mig).toHaveBeenCalledExactlyOnceWith({ providerId: "google", modelId: "m", enabled: true });
    });
    let avail = false;
    const pMig = vi.fn(async () => avail);
    const fp = await runLegacy(
      [nat("p-off", "google", "m", false), nat("p-on", "google", "m", true)],
      { sqlite: true, preservePreset: true, migrateNativePlan: pMig },
    );
    eq((await fp.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations, ["p-off", "p-on"]);
    await fp.close();
    avail = true;
    const fp2 = await svc({ dir: fp.dir, preservePreset: true, migrateNativePlan: pMig });
    eq((await fp2.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations, []);

    const fOnce = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValue(undefined);
    const ff = await runLegacy(nat("n", "anthropic", "c", false), { initialize: false, migrateNativePlan: fOnce });
    await rejT(ff.service.initialize(), "blocked");
    await ff.service.initialize();
    const fNoCb = await runLegacy(nat("n", "google", "g"), { initialize: false });
    await rej(fNoCb.service.initialize(), { code: "search_native_migration_required" });
    const fSt = await runLegacy(nat("pn"), {
      initialize: false, migrateNativePlan: vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("disk")),
    });
    await fSt.service.initialize();
    await rejT(fSt.service.initialize(), "disk");
    eq((await fSt.harness.snapshot(KuloSearchDoc, BG))!.pendingNativeMigrations, ["pn"]);
  });
});

describe("MCP & stdio search adapters", () => {
  beforeEach(() => {
    runM.mockReset().mockImplementation(real.run);
    fetchM.mockReset().mockImplementation(real.fetchPage);
  });

  const ks = (s: string) => Object.fromEntries(s.split(" ").map((k) => [k, {}]));
  const mkT = (name: string, props: string | Record<string, unknown>, req: string[] = []) => ({
    name,
    inputSchema: { type: "object" as const, properties: typeof props === "string" ? ks(props) : props, required: req, additionalProperties: false },
  });
  const exaS = mkT("web_search_exa", "query objective numResults", ["query", "objective"]);
  const exaF = mkT("web_fetch_exa", "urls maxCharacters", ["urls"]);
  const lf: typeof fetch = (i, init) => {
    const req = new Request(i, init);
    return new URL(req.url).hostname === "127.0.0.1" ? fetch(req) : fail("remote");
  };
  const txtRes = (text: string): SearchMcpResult => ({ content: [{ type: "text", text }] });
  async function srv(tools: SearchMcpSession["tools"], reply: string | Record<string, unknown> | (() => SearchMcpResult)) {
    const onCall = typeof reply === "function"
      ? reply
      : () => (typeof reply === "string" ? txtRes(reply)
        : "content" in reply ? (reply as unknown as SearchMcpResult) : { content: [], structuredContent: reply });
    const s = await startSearchMcpFixture({ tools, onCall });
    registerCleanup(() => s.close());
    return s;
  }
  const runAdM = (ad: "exa" | "tavily", u: string, input: WebSearchInput = { query: "q" }, apiKey?: string, f = lf) =>
    runAd({ plan: mkP(ad, u), apiKey, input, fetch: f });
  const fpM = (ad: "exa" | "tavily", u: string, target = PAGE, apiKey?: string) =>
    fetchAd({ plan: mkP(ad, u), apiKey, fetch: lf }, target);
  const failK = (p: Promise<unknown>, kind: string) => rej(p, { failure: { kind } });
  function stdio(tools: SearchMcpSession["tools"], call: SearchMcpSession["call"]) {
    const s = { tools, call: vi.fn(call) };
    vi.spyOn(mcp, "withSearchMcp").mockImplementation(async (_o, fn) => fn(s));
    return s;
  }

  it("filters Exa results, isolates auth/sessions, and parses labeled text", async () => {
    const s = await srv([exaS], () => ({
      content: [{ type: "text", text: "[P](https://bad.example.net/)" }],
      structuredContent: {
        results: [
          { title: "D", url: "https://docs.example.com/s#a", highlights: ["H1"], publishedDate: "2026-11-16" },
          { title: "P", url: "http://127.0.0.1/admin" }, { title: "O", url: "https://other.example.net/a" },
          { title: "Dup", url: "https://docs.example.com/s#a" }, { title: "Two", url: "https://docs.example.com/two" },
        ],
      },
    }));
    const r = await runAdM("exa", s.url, {
      query: "docs", maxResults: 1, includeDomains: ["example.com"], excludeDomains: ["ads.example.com"], timeRange: "week",
    });
    const obj = "Find reliable sources answering this query. Only use example.com."
      + " Exclude ads.example.com. Use sources from the past week.";
    eq(s.calls, [{ name: "web_search_exa", args: { query: "docs", numResults: 1, objective: obj } }]);
    mo(r.sources, [{ title: "D", content: "H1", publishedAt: "2026-11-16", id: expect.stringMatching(/^source-[a-f0-9]{16}$/) }]);
    is(s.activeSessions, 0);

    const tProps = {
      ...ks("query time_range include_domains exclude_domains search_depth"),
      max_results: { minimum: 5 }, include_raw_content: { type: "boolean" },
    };
    const s2 = await srv([exaS, mkT("tavily_search", tProps, ["query"])], { results: [] });
    const seen: Array<[string | null, string | null]> = [];
    const rec: typeof fetch = (i, init) => {
      const req = new Request(i, init);
      seen.push([req.headers.get("authorization"), req.headers.get("x-api-key")]);
      return lf(req);
    };
    await runAdM("exa", s2.url, { query: "a" }, "exa-a", rec);
    is(seen.every(([a, k]) => k === "exa-a" && !a), true);
    seen.length = 0;
    const tIn: WebSearchInput = { query: "b", maxResults: 2, timeRange: "month", includeDomains: ["example.com"] };
    await runAdM("tavily", s2.url, tIn, "t-b", rec);
    is(seen.every(([a, k]) => a === "Bearer t-b" && !k), true);
    mo(s2.calls[1], {
      name: "tavily_search",
      args: { query: "b", max_results: 5, include_raw_content: false, time_range: "month", include_domains: ["example.com"] },
    });
    eq([s2.connections, s2.activeSessions], [2, 0]);

    await runSeq(["exa", "tavily"] as const, async (ad) => {
      const pre = ad === "tavily" ? "Request ID: r1\nDetailed Results:\n\n" : "";
      const txt = `${pre}Title: D\nURL: ${DOCS}\nContent: Ex\nRaw Content: Full\n\nTitle: T2\nURL: ${EX}/2\nContent: O`;
      const s3 = await srv([mkT(ad === "exa" ? "web_search_exa" : "tavily_search", "query objective", ["query"])], txt);
      const r3 = await runAdM(ad, s3.url, { query: "d" }, ad === "tavily" ? "k" : undefined);
      eq(r3.sources.map((x) => x.url), [DOCS, `${EX}/2`]);
      mo(r3.sources[0], { snippet: "Ex", content: "Full" });
    });
  });

  it.each([
    ["empty", [exaS], { results: [] }],
    ["ungrounded", [exaS], { results: [{ url: "http://169.254.169.254/a", title: "M" }] }],
    ["upstream", [exaS], { results: [{ url: `${EX}/a` }], truncated: true }],
    ["upstream", [exaS], { results: [{ url: `${EX}/a`, text: "x".repeat(200_001) }] }],
    ["upstream", [exaS], `Try [x](${EX}/).`],
    ["unsupported_tool", [mkT("random_search", "query")], { content: [] }],
  ] as const)("handles %s MCP result", async (exp, tools, reply) => {
    const s = await srv([...tools], reply as string | Record<string, unknown>);
    const p = runAdM("exa", s.url);
    await (exp === "empty" ? p.then((r) => eq(r.sources, [])) : failK(p, exp));
    exp === "unsupported_tool" && expect(s.calls).toHaveLength(0);
    is(s.activeSessions, 0);
  });

  it("reads MCP pages and normalizes Brave & DuckDuckGo stdio", async () => {
    const s1 = await srv([exaF], { results: [{ title: "Full", url: PAGE, text: "Ev." }] });
    mo(await fpM("exa", s1.url), { title: "Full", content: "Ev.", truncated: false });
    eq(s1.calls, [{ name: "web_fetch_exa", args: { urls: [PAGE], maxCharacters: 48001 } }]);

    const s2 = await srv([exaF], `# Title\nURL: ${PAGE}\nPublished: 2026-11-16\n\nBody.`);
    mo(await fpM("exa", s2.url), { title: "Title", content: "Body." });

    const tvT = mkT("tavily_extract", "urls format extract_depth include_images", ["urls"]);
    const tv = await srv([tvT], `Detailed Results:\n\nURL: ${PAGE}\nRaw Content: # Art\n\nBody.`);
    mo(await fpM("tavily", tv.url, PAGE, "k"), { title: "Art", content: "# Art\n\nBody." });
    mo(tv.calls[0]?.args, { format: "markdown", extract_depth: "advanced", include_images: false });

    const bad = await srv([exaF], {
      results: [{ url: "https://o.example.com/", text: "O" }], failed_results: [{ url: PAGE, error: "t" }],
    });
    await rejT(fpM("exa", bad.url, "http://127.0.0.1/admin"), "公开");
    is(bad.connections, 0);
    await failK(fpM("exa", bad.url), "upstream");

    const bK = "query count maximum_number_of_urls maximum_number_of_tokens enable_source_metadata freshness";
    const b1 = stdio([mkT("brave_llm_context", bK, ["query"])], async () => ({
      content: [],
      structuredContent: {
        grounding: { generic: [{ url: `${EX}/b`, title: "B", snippets: ["C1", "C2"] }] },
        sources: { [`${EX}/b`]: { age: ["Mon", "2026-11-16"] } },
      },
    }));
    const brv = (input: WebSearchInput) => runAd({ plan: mkP("brave"), apiKey: "k", input });
    const br = await brv({
      query: "d", maxResults: 3, includeDomains: ["example.com"], excludeDomains: ["ads.example.com"], timeRange: "day",
    });
    expect(b1.call).toHaveBeenCalledWith("brave_llm_context", {
      query: "d (site:example.com) -site:ads.example.com", count: 3,
      maximum_number_of_urls: 3, maximum_number_of_tokens: 8192, enable_source_metadata: true, freshness: "pd",
    });
    mo(br.sources[0], { content: "C1\n\nC2", publishedAt: "2026-11-16" });
    is(await fetchAd({ plan: mkP("brave") }, PAGE), undefined);

    stdio([mkT("brave_web_search", "query count extra_snippets", ["query"])], async () =>
      txtRes(str({ url: `${EX}/a`, title: "W", description: "Ex" })));
    mo((await brv({ query: "q" })).sources[0], { title: "W", snippet: "Ex" });

    stubEnv({ HTTPS_PROXY: "http://127.0.0.1:1234", https_proxy: "", NO_PROXY: "", no_proxy: "" });
    const ddgH = "**Provider:** duckduckgo";
    const ddgRef = 'Full search results are stored as responseId "s1".';
    const d1 = stdio([
      mkT("web_search", "query numResults provider includeContent domainFilter recencyFilter proxy"),
      mkT("get_search_content", "responseId queryIndex offset limit"),
    ], async (n) => txtRes(
      n === "web_search"
        ? `${ddgH}\n\n1. D\n   ${DOCS}\n\n---\n${ddgRef}`
        : `## Results for: "q"\n\n${ddgH}\n\n### D\n${DOCS}\n\nSnip\n\n`,
    ));
    const ddg = (input: WebSearchInput = { query: "d" }) => runAd({ plan: mkP("duckduckgo"), input });
    const dr = await ddg({ query: "d", timeRange: "week", excludeDomains: ["ads.example.com"] });
    eq(d1.call.mock.calls, [
      ["web_search", {
        query: "d", numResults: 5, provider: "duckduckgo", includeContent: false,
        domainFilter: ["-ads.example.com"], recencyFilter: "week", proxy: "http://127.0.0.1:1234/",
      }],
      ["get_search_content", { responseId: "s1", queryIndex: 0, offset: 0, limit: 100000 }],
    ]);
    mo(dr.sources[0], { title: "D", content: "Snip" });
    await runSeq([`**Provider:** auto\n\n1. D\n   ${DOCS}`, `${ddgH}\n\n---\n${ddgRef}\nShowing chars 0-100 of 200.`], (badTxt) => (
      stdio([mkT("web_search", "provider query"), mkT("get_search_content", {})], async () => txtRes(badTxt)),
      failK(ddg(), "upstream")
    ));

    const sf = stdio([mkT("fetch_content", "url mode proxy")], async () =>
      txtRes('# Art\n\nBody.\n---\nFull content is stored as responseId "s1".'));
    mo(await fetchAd({ plan: mkP("duckduckgo") }, PAGE), { title: "Art", content: "# Art\n\nBody." });
    mo(sf.call.mock.calls[0]?.[1], { url: PAGE, mode: "readable" });
  });
});

describe("citations, web_search tool & evidence history", () => {
  const cite = `[Docs](${DOCS})`;
  const srcOf = (url: string, id = "source-1"): WebSource => ({ id, title: "官方资料", url, snippet: "摘要" });
  const exSrc = (p: string, id?: string) => srcOf(`${EX}${p}`, id);
  const mkE = (id: number, kind: string, model?: unknown[], data?: unknown) =>
    ({ id, conversationId: 1, kind, model, data }) as unknown as EntryRecord;
  const mkU = (id = 1) => mkE(id, "pi.user", [{ role: "user", content: "secret-req", timestamp: 1 }]);
  const mkR = (src: WebSource, id = 2, x: Record<string, unknown> = {}) => mkE(id, "pi.tool-result", [{
    role: "toolResult", toolName: "web_search", isError: false,
    content: [{ type: "text", text: "secret-page" }], details: { sources: [src], ...x },
  }]);
  const mkA = (text: string, id = 3) => mkE(id, "pi.assistant", [{ role: "assistant", content: [{ type: "text", text }], timestamp: 2 }]);
  const A200 = mkA(cite, 200);
  const mkNat = (stopReason: string, x: Record<string, unknown> = {}) => mkE(2, "pi.assistant", [{
    role: "assistant", content: [{ type: "text", text: "secret-ans" }], stopReason, kuloSearchSources: [SRC], ...x,
  }]);
  const ids = (t: string, list: WebSource[]) => cited(t, list).map((x) => x.id);
  const lastSrc = (es: EntryRecord[]) => disp(es).at(-1)?.sources;
  const proj = (h: SearchEvidenceHistory, e: EntryRecord[]) => h.project(e, disp);
  const pSrc = (h: SearchEvidenceHistory) => proj(h, [A200])[0]?.sources;
  const restore = async (itemsOrFn: EntryRecord[] | ReturnType<typeof vi.fn>) => {
    const entries = typeof itemsOrFn === "function" ? itemsOrFn : vi.fn().mockResolvedValue({ items: itemsOrFn });
    const pref = await loadPref({ entries } as unknown as Pick<Conversation, "entries">, A200, BG);
    const h = new SearchEvidenceHistory();
    h.remember(pref);
    return { pref, h };
  };

  it("sanitizes sources, rejects unsafe URLs, and extracts valid citations", () => {
    const cl = sanitize([
      { ...srcOf("https://EXAMPLE.com"), apiKey: "leak", title: " 官方\n资料 " },
      exSrc("/", "dup"),
      { ...srcOf(PAGE, "s2"), content: "x".repeat(30_000), fetchedAt: 1 },
    ]);
    eq([cl.length, cl[0], cl[1]?.content?.length, cl[1]?.fetchedAt, str(cl).includes("leak")],
      [2, { id: "source-1", title: "官方 资料", url: `${EX}/`, snippet: "摘要" }, 24_000, 1, false]);
    eq([sanitize(null), sanitize([null, [], { url: `${EX}/` }, exSrc("/", "bad:id")])], [[], []]);
    expect(sanitize(Array.from({ length: 200 }, (_, i) => exSrc(`/${i}`, `s-${i}`)))).toHaveLength(40);
    [
      "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "//example.com", "https://u:s@example.com/",
      "http://localhost/a", "http://127.0.0.1/", "http://169.254.169.254/", `${EX}/\npath`, `${EX}/\\path`,
    ].forEach((u) => eq(sanitize([srcOf(u)]), []));

    const base = [exSrc("/g", "a"), exSrc("/g?l=1", "b"), srcOf("https://o.example.com/", "c")];
    eq([ids(`[d](${EX}/g)`, base), cited(`${EX}/g.evil`, base), cited("[x](https://inv.example.com/)", base)], [["a"], [], []]);
    const cx = [exSrc("/G_(t)", "a"), exSrc("/?a=1&b=2", "b"), exSrc("/ref", "c"), exSrc("/auto", "d")];
    const md = `[g](${EX}/G_(t) "T")\n\n[q](<${EX}/?a=1&amp;b=2>)\n\n[r][ref]\n\n[ref]: ${EX}/ref\n\n<${EX}/auto>`;
    eq([ids(md, cx), ids(`[g](${EX}/G_\\(t\\))`, cx), ids(`[ref]\n\n[ref]: ${EX}/ref`, cx)], [["a", "b", "c", "d"], ["a"], ["c"]]);

    const u = `${EX}/a`;
    [
      `\`[x](${u})\``, `\`\`\`md\n[x](${u})\n\`\`\``, `~~~md\n[x](${u})\n~~~`, `    [x](${u})`,
      `![i](${u})`, `![i](<${u}>)`, `[u]: ${u}`, "[source:source-1]", `\\[x](${u})`,
    ].forEach((t) => eq(cited(t, [srcOf(u)]), []));
  });

  it("executes web_search tool and preserves citations across durable history", async () => {
    const search = vi.fn(async () => ({ query: "d", planId: "s1", planName: "T1", sources: [SRC], attempts: [] }));
    const ok = await createWebSearchTool(() => ({ search }) as unknown as KuloSearch).execute(
      { query: "d", max_results: 3, include_domains: ["example.com"], time_range: "week" }, {} as ToolExecutionApi, BG);
    expect(search).toHaveBeenCalledWith({
      query: "d", maxResults: 3, includeDomains: ["example.com"], excludeDomains: undefined, timeRange: "week",
    }, undefined);
    mo(ok, { details: { sources: [SRC] }, output: [expect.objectContaining({ text: expect.stringContaining("Cite supporting sources") })] });

    const fl: SearchFailure = { kind: "auth", message: "认证失败", upstreamStatus: 401, upstreamCode: "invalid_api_key", requestId: "r1", retryable: false };
    const at = [{ planId: "a1", name: "T1", error: fl.message, failure: fl }];
    const er = await createWebSearchTool(() => ({ search: vi.fn(() => Promise.reject(new SearchError(502, "search_all_failed", fl.message, fl, at))) }) as unknown as KuloSearch)
      .execute({ query: "d" }, {} as ToolExecutionApi, BG);
    eq([er.isError, str(er).includes("apiKey")], [true, false]);
    mo(er.details, { failure: fl, attempts: at });

    const res = mkR(SRC, 2, { searchSuggestions: "<div>S</div>" });
    eq([lastSrc(JSON.parse(str([mkU(), res, mkA(cite)]))), lastSrc([mkU(), res, mkA("None.")])], [[SRC], undefined]);
    const pub = mkE(3, "kulo.content_publication", undefined, { parts: [{ type: "markdown", partId: "b", text: cite }], fallbackText: "P" });
    mo(disp([mkU(), res, pub]).at(-1), { sources: [SRC], searchSuggestions: ["<div>S</div>"] });
    const bad = mkR(SRC);
    (bad.model![0] as unknown as { isError: boolean }).isError = true;
    eq([lastSrc([mkU(), res, mkU(4), mkA(cite, 5)]), lastSrc([mkU(), bad, mkA(cite)])], [undefined, undefined]);
    const wRel = mkE(2, "kulo.worker_relay", undefined, {
      ticketId: "t", title: "R", role: "researcher", state: "ready", summary: "F", deliverable: cite, question: null, sources: [SRC],
    });
    eq(lastSrc([mkU(), wRel, mkA(cite)]), [SRC]);

    const h1 = new SearchEvidenceHistory();
    h1.projectionEntries([mkU(1), res, { ...mkE(3, "kulo.worker_relay"), data: { summary: "secret-rel", sources: [] } } as unknown as EntryRecord]);
    eq([str(h1.projectionEntries([A200]).slice(0, -1)).includes("secret-rel"), pSrc(h1)], [false, [SRC]]);

    const nat = mkNat("stop", { kuloSearchSuggestions: ["<div>N</div>"] });
    const h2 = new SearchEvidenceHistory();
    mo(proj(h2, [mkU(1), nat]).at(-1), { sources: [SRC], searchSuggestions: ["<div>N</div>"] });
    eq([pSrc(h2), proj(h2, [mkU(201), mkA(cite, 202)]).at(-1)?.sources], [[SRC], undefined]);
    ["error", "aborted", "length"].forEach((r) => is(lastSrc([mkU(1), mkNat(r)]), undefined));

    const h3 = new SearchEvidenceHistory();
    proj(h3, [mkU(1), res]);
    proj(h3, Array.from({ length: 180 }, (_, i) => mkE(i + 3, "pi.assistant", [{ role: "assistant", content: [], timestamp: 2 }])));
    mo(proj(h3, [A200]), [{ id: 200, sources: [SRC], searchSuggestions: ["<div>S</div>"] }]);

    const [r1, r2, r3] = [await restore([nat, mkU(1)]), null, await restore([mkU(180), res, mkU(1)])] as const;
    eq([str(r1.pref).includes("secret-ans"), pSrc(r1.h)], [false, [SRC]]);
    const paged = vi.fn()
      .mockResolvedValueOnce({ items: [mkE(170, "pi.assistant", [])], next: "p2" })
      .mockResolvedValueOnce({ items: [res, mkU(1)], next: "old" });
    const r2v = await restore(paged);
    eq([paged.mock.calls.length, /secret-req|secret-page/.test(str(r2v.pref)), pSrc(r2v.h), pSrc(r3.h)], [2, false, [SRC], undefined]);

    // Pre-window CoordinatorEventEntry (e.g. scheduled check-in or legacy relay/recovery) must preserve data and never throw
    const hCoord = new SearchEvidenceHistory();
    const coordCheckin = mkE(10, "kulo.coordinator_event", [{ role: "user", content: "[KULO_MAIN_CHECKIN]", timestamp: 1 }], {
      eventKind: "main_scheduled_checkin", checkinId: "c1", contextOnly: true,
    });
    const coordRelay = mkE(11, "kulo.coordinator_event", [{ role: "user", content: "[KULO_WORKER_RELAY]", timestamp: 2 }], {
      sourceEntryKind: "kulo.worker_relay", ticketId: "T-1", state: "ready", sources: [SRC],
    });
    const legacyInternal = mkE(12, "pi.user", [{ role: "user", content: "[KULO_MAIN_CHECKIN]\nCheck.", timestamp: 3 }]);
    hCoord.remember([coordCheckin, coordRelay, legacyInternal]);
    const hRecov = new SearchEvidenceHistory();
    const coordRecovery = mkE(13, "kulo.coordinator_event", [{ role: "user", content: "[KULO_RECOVERY]", timestamp: 4 }], {
      sourceEntryKind: "kulo.worker_recovery", ticketId: "T-2", rootTicketId: "T-2",
    });
    hRecov.remember([coordRecovery]);
    const hiddenAsst = mkA("hidden-recovery-reply", 199);
    expect(() => proj(hCoord, [A200])).not.toThrow();
    eq(proj(hCoord, [A200])[0]?.sources, [SRC]);
    expect(proj(hRecov, [hiddenAsst, A200]).some((m) => m.id === 199)).toBe(false);
  });
});
