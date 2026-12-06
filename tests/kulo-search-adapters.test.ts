import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { SearchFailure, SearchPlanView, WebSearchInput, WebSource } from "@kulo/protocol";
import { extractDisplayMessages as disp } from "../packages/hub/src/hub.js";
import { SearchError, type KuloSearch } from "../packages/hub/src/search.js";
import {
  fetchSearchPageAdapter as fetchPage, runSearchAdapter as runAd,
} from "../packages/hub/src/search-adapters.js";
import {
  loadSearchEvidencePrefix as loadPref, SearchEvidenceHistory,
} from "../packages/hub/src/search-history.js";
import * as mcp from "../packages/hub/src/search-mcp.js";
import type { SearchMcpResult, SearchMcpSession } from "../packages/hub/src/search-mcp.js";
import {
  sanitizeSearchSources as sanitize, selectCitedSources as cited,
} from "../packages/hub/src/search-sources.js";
import { createWebSearchTool } from "../packages/hub/src/tools-search.js";
import { startSearchMcpFixture } from "../packages/hub/test/search-mcp-fixture.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const EX = "https://example.com";
const DOCS = `${EX}/docs`;
const PAGE = `${EX}/page`;
const ks = (s: string) => Object.fromEntries(s.split(" ").map((k) => [k, {}]));
const mkT = (name: string, props: Record<string, unknown>, req: string[] = []) => ({
  name,
  inputSchema: { type: "object" as const, properties: props, required: req, additionalProperties: false },
});
const exaS = mkT("web_search_exa", ks("query objective numResults"), ["query", "objective"]);
const exaF = mkT("web_fetch_exa", ks("urls maxCharacters"), ["urls"]);
const mkP = (adapter: SearchPlanView["adapter"], baseUrl?: string): SearchPlanView => ({
  id: "s1", name: "S", adapter, enabled: true, hasCredential: false,
  revision: 1, status: "unverified", createdAt: 1, updatedAt: 1, ...(baseUrl ? { baseUrl } : {}),
});
const lf: typeof fetch = (i, init) => {
  const req = new Request(i, init);
  if (new URL(req.url).hostname !== "127.0.0.1") throw new Error("remote");
  return fetch(req);
};
async function srv(tools: SearchMcpSession["tools"], onCall: () => SearchMcpResult) {
  const s = await startSearchMcpFixture({ tools, onCall });
  registerCleanup(() => s.close());
  return s;
}
const txtRes = (text: string): SearchMcpResult => ({ content: [{ type: "text", text }] });
const srvTxt = (t: SearchMcpSession["tools"], text: string) => srv(t, () => txtRes(text));
const srvDat = (t: SearchMcpSession["tools"], d: Record<string, unknown>) =>
  srv(t, () => ({ content: [], structuredContent: d }));
const runM = (ad: "exa" | "tavily", u: string, input: WebSearchInput = { query: "q" }, apiKey?: string, f = lf) =>
  runAd({ plan: mkP(ad, u), apiKey, input, fetch: f });
const fpM = (ad: "exa" | "tavily", u: string, target = PAGE, apiKey?: string) =>
  fetchPage({ plan: mkP(ad, u), apiKey, fetch: lf }, target);
const failK = (p: Promise<unknown>, kind: string) => expect(p).rejects.toMatchObject({ failure: { kind } });
function stdio(tools: SearchMcpSession["tools"], call: SearchMcpSession["call"]) {
  const s = { tools, call: vi.fn(call) };
  vi.spyOn(mcp, "withSearchMcp").mockImplementation(async (_o, fn) => fn(s));
  return s;
}
const srcOf = (url: string, id = "source-1"): WebSource => ({ id, title: "官方资料", url, snippet: "摘要" });
const mkE = (id: number, kind: string, model?: unknown[], data?: unknown) =>
  ({ id, conversationId: 1, kind, model, data }) as unknown as EntryRecord;
const mkU = (id = 1) => mkE(id, "pi.user", [{ role: "user", content: "secret-req", timestamp: 1 }]);
const mkR = (src: WebSource, id = 2, x: Record<string, unknown> = {}) => mkE(id, "pi.tool-result", [{
  role: "toolResult", toolName: "web_search", isError: false,
  content: [{ type: "text", text: "secret-page" }], details: { sources: [src], ...x },
}]);
const mkA = (text: string, id = 3) =>
  mkE(id, "pi.assistant", [{ role: "assistant", content: [{ type: "text", text }], timestamp: 2 }]);

afterEach(() => vi.restoreAllMocks());

describe("MCP & stdio search adapters", () => {
  it("filters Exa results, isolates auth/sessions, and parses labeled text", async () => {
    const s = await srv([exaS], () => ({
      content: [{ type: "text", text: "[P](https://bad.example.net/)" }],
      structuredContent: {
        results: [
          { title: "D", url: "https://docs.example.com/s#a", highlights: ["H1"], publishedDate: "2026-11-16" },
          { title: "P", url: "http://127.0.0.1/admin" },
          { title: "O", url: "https://other.example.net/a" },
          { title: "Dup", url: "https://docs.example.com/s#a" },
          { title: "Two", url: "https://docs.example.com/two" },
        ],
      },
    }));
    const r = await runM("exa", s.url, {
      query: "docs", maxResults: 1, includeDomains: ["example.com"],
      excludeDomains: ["ads.example.com"], timeRange: "week",
    });
    const obj = "Find reliable sources answering this query. Only use example.com."
      + " Exclude ads.example.com. Use sources from the past week.";
    expect(s.calls).toEqual([{ name: "web_search_exa", args: { query: "docs", numResults: 1, objective: obj } }]);
    expect(r.sources).toMatchObject([{
      title: "D", content: "H1", publishedAt: "2026-11-16",
      id: expect.stringMatching(/^source-[a-f0-9]{16}$/),
    }]);
    expect(s.activeSessions).toBe(0);

    const tProps = {
      ...ks("query time_range include_domains exclude_domains search_depth"),
      max_results: { minimum: 5 }, include_raw_content: { type: "boolean" },
    };
    const s2 = await srvDat([exaS, mkT("tavily_search", tProps, ["query"])], { results: [] });
    const seen: Array<[string | null, string | null]> = [];
    const rec: typeof fetch = (i, init) => {
      const req = new Request(i, init);
      seen.push([req.headers.get("authorization"), req.headers.get("x-api-key")]);
      return lf(req);
    };
    await runM("exa", s2.url, { query: "a" }, "exa-a", rec);
    expect(seen.every(([a, k]) => k === "exa-a" && !a)).toBe(true);
    seen.length = 0;
    const tIn: WebSearchInput = { query: "b", maxResults: 2, timeRange: "month", includeDomains: ["example.com"] };
    await runM("tavily", s2.url, tIn, "t-b", rec);
    expect(seen.every(([a, k]) => a === "Bearer t-b" && !k)).toBe(true);
    expect(s2.calls[1]).toMatchObject({
      name: "tavily_search",
      args: {
        query: "b", max_results: 5, include_raw_content: false,
        time_range: "month", include_domains: ["example.com"],
      },
    });
    expect([s2.connections, s2.activeSessions]).toEqual([2, 0]);

    for (const ad of ["exa", "tavily"] as const) {
      const pre = ad === "tavily" ? "Request ID: r1\nDetailed Results:\n\n" : "";
      const txt = `${pre}Title: D\nURL: ${DOCS}\nContent: Ex\nRaw Content: Full\n\nTitle: T2\nURL: ${EX}/2\nContent: O`;
      const nm = ad === "exa" ? "web_search_exa" : "tavily_search";
      const s3 = await srvTxt([mkT(nm, ks("query objective"), ["query"])], txt);
      const r3 = await runM(ad, s3.url, { query: "d" }, ad === "tavily" ? "k" : undefined);
      expect(r3.sources.map((x) => x.url)).toEqual([DOCS, `${EX}/2`]);
      expect(r3.sources[0]).toMatchObject({ snippet: "Ex", content: "Full" });
    }
  });

  it.each([
    ["empty", [exaS], { content: [], structuredContent: { results: [] } }],
    ["ungrounded", [exaS], { content: [], structuredContent: { results: [{ url: "http://169.254.169.254/a", title: "M" }] } }],
    ["upstream", [exaS], { content: [], structuredContent: { results: [{ url: `${EX}/a` }], truncated: true } }],
    ["upstream", [exaS], { content: [], structuredContent: { results: [{ url: `${EX}/a`, text: "x".repeat(200_001) }] } }],
    ["upstream", [exaS], txtRes(`Try [x](${EX}/).`)],
    ["unsupported_tool", [mkT("random_search", ks("query"))], { content: [] }],
  ] as const)("handles %s MCP result", async (exp, tools, reply) => {
    const s = await srv([...tools], () => reply as SearchMcpResult);
    const p = runM("exa", s.url);
    if (exp === "empty") expect((await p).sources).toEqual([]);
    else await failK(p, exp);
    if (exp === "unsupported_tool") expect(s.calls).toHaveLength(0);
    expect(s.activeSessions).toBe(0);
  });

  it("reads MCP pages and normalizes Brave & DuckDuckGo stdio", async () => {
    const s1 = await srvDat([exaF], { results: [{ title: "Full", url: PAGE, text: "Ev." }] });
    expect(await fpM("exa", s1.url)).toMatchObject({ title: "Full", content: "Ev.", truncated: false });
    expect(s1.calls).toEqual([{ name: "web_fetch_exa", args: { urls: [PAGE], maxCharacters: 48001 } }]);

    const s2 = await srvTxt([exaF], `# Title\nURL: ${PAGE}\nPublished: 2026-11-16\n\nBody.`);
    expect(await fpM("exa", s2.url)).toMatchObject({ title: "Title", content: "Body." });

    const tvT = mkT("tavily_extract", ks("urls format extract_depth include_images"), ["urls"]);
    const tv = await srvTxt([tvT], `Detailed Results:\n\nURL: ${PAGE}\nRaw Content: # Art\n\nBody.`);
    expect(await fpM("tavily", tv.url, PAGE, "k")).toMatchObject({ title: "Art", content: "# Art\n\nBody." });
    expect(tv.calls[0]?.args).toMatchObject({ format: "markdown", extract_depth: "advanced", include_images: false });

    const bad = await srvDat([exaF], {
      results: [{ url: "https://o.example.com/", text: "O" }],
      failed_results: [{ url: PAGE, error: "t" }],
    });
    await expect(fpM("exa", bad.url, "http://127.0.0.1/admin")).rejects.toThrow("公开");
    expect(bad.connections).toBe(0);
    await failK(fpM("exa", bad.url), "upstream");

    const bK = "query count maximum_number_of_urls maximum_number_of_tokens enable_source_metadata freshness";
    const b1 = stdio([mkT("brave_llm_context", ks(bK), ["query"])], async () => ({
      content: [],
      structuredContent: {
        grounding: { generic: [{ url: `${EX}/b`, title: "B", snippets: ["C1", "C2"] }] },
        sources: { [`${EX}/b`]: { age: ["Mon", "2026-11-16"] } },
      },
    }));
    const brv = (input: WebSearchInput) => runAd({ plan: mkP("brave"), apiKey: "k", input });
    const br = await brv({
      query: "d", maxResults: 3, includeDomains: ["example.com"],
      excludeDomains: ["ads.example.com"], timeRange: "day",
    });
    expect(b1.call).toHaveBeenCalledWith("brave_llm_context", {
      query: "d (site:example.com) -site:ads.example.com", count: 3,
      maximum_number_of_urls: 3, maximum_number_of_tokens: 8192, enable_source_metadata: true, freshness: "pd",
    });
    expect(br.sources[0]).toMatchObject({ content: "C1\n\nC2", publishedAt: "2026-11-16" });
    expect(await fetchPage({ plan: mkP("brave") }, PAGE)).toBeUndefined();

    stdio([mkT("brave_web_search", ks("query count extra_snippets"), ["query"])], async () =>
      txtRes(JSON.stringify({ url: `${EX}/a`, title: "W", description: "Ex" })),
    );
    expect((await brv({ query: "q" })).sources[0]).toMatchObject({ title: "W", snippet: "Ex" });

    stubEnv({ HTTPS_PROXY: "http://127.0.0.1:1234", https_proxy: "", NO_PROXY: "", no_proxy: "" });
    const d1 = stdio([
      mkT("web_search", ks("query numResults provider includeContent domainFilter recencyFilter proxy")),
      mkT("get_search_content", ks("responseId queryIndex offset limit")),
    ], async (n) => txtRes(
      n === "web_search"
        ? `**Provider:** duckduckgo\n\n1. D\n   ${DOCS}\n\n---\nFull search results are stored as responseId "s1".`
        : `## Results for: "q"\n\n**Provider:** duckduckgo\n\n### D\n${DOCS}\n\nSnip\n\n`,
    ));
    const ddg = (input: WebSearchInput = { query: "d" }) => runAd({ plan: mkP("duckduckgo"), input });
    const dr = await ddg({ query: "d", timeRange: "week", excludeDomains: ["ads.example.com"] });
    expect(d1.call.mock.calls).toEqual([
      [
        "web_search",
        {
          query: "d", numResults: 5, provider: "duckduckgo", includeContent: false,
          domainFilter: ["-ads.example.com"], recencyFilter: "week", proxy: "http://127.0.0.1:1234/",
        },
      ],
      ["get_search_content", { responseId: "s1", queryIndex: 0, offset: 0, limit: 100000 }],
    ]);
    expect(dr.sources[0]).toMatchObject({ title: "D", content: "Snip" });

    for (const badTxt of [
      `**Provider:** auto\n\n1. D\n   ${DOCS}`,
      '**Provider:** duckduckgo\n\n---\nFull search results are stored as responseId "s1".\nShowing chars 0-100 of 200.',
    ]) {
      stdio([mkT("web_search", ks("provider query")), mkT("get_search_content", {})], async () => txtRes(badTxt));
      await failK(ddg(), "upstream");
    }

    const sf = stdio([mkT("fetch_content", ks("url mode proxy"))], async () =>
      txtRes('# Art\n\nBody.\n---\nFull content is stored as responseId "s1".'),
    );
    expect(await fetchPage({ plan: mkP("duckduckgo") }, PAGE)).toMatchObject({ title: "Art", content: "# Art\n\nBody." });
    expect(sf.call.mock.calls[0]?.[1]).toMatchObject({ url: PAGE, mode: "readable" });
  });
});

describe("citations, web_search tool & evidence history", () => {
  const src: WebSource = { id: "source-docs", title: "Docs", url: DOCS, snippet: "Doc." };
  const cite = `[Docs](${DOCS})`;
  const ids = (t: string, list: WebSource[]) => cited(t, list).map((x) => x.id);
  const lastSrc = (es: EntryRecord[]) => disp(es).at(-1)?.sources;
  const proj = (h: SearchEvidenceHistory, e: EntryRecord[]) => h.project(e, disp);
  const mkNat = (stopReason: string, x: Record<string, unknown> = {}) => mkE(2, "pi.assistant", [{
    role: "assistant", content: [{ type: "text", text: "secret-ans" }],
    stopReason, kuloSearchSources: [src], ...x,
  }]);
  const restore = async (entries: ReturnType<typeof vi.fn>) => {
    const pref = await loadPref({ entries } as unknown as Pick<Conversation, "entries">, mkA(cite, 200), BG);
    const h = new SearchEvidenceHistory();
    h.remember(pref);
    return { pref, h };
  };

  it("sanitizes sources, rejects unsafe URLs, and extracts valid citations", () => {
    const cl = sanitize([
      { ...srcOf("https://EXAMPLE.com"), apiKey: "leak", title: " 官方\n资料 " },
      srcOf(`${EX}/`, "dup"),
      { ...srcOf(PAGE, "s2"), content: "x".repeat(30_000), fetchedAt: 1 },
    ]);
    expect(cl).toHaveLength(2);
    expect(cl[0]).toEqual({ id: "source-1", title: "官方 资料", url: `${EX}/`, snippet: "摘要" });
    expect([cl[1]?.content?.length, cl[1]?.fetchedAt, JSON.stringify(cl).includes("leak")])
      .toEqual([24_000, 1, false]);
    expect([sanitize(null), sanitize([null, [], { url: `${EX}/` }, srcOf(`${EX}/`, "bad:id")])]).toEqual([[], []]);
    expect(sanitize(Array.from({ length: 200 }, (_, i) => srcOf(`${EX}/${i}`, `s-${i}`)))).toHaveLength(40);
    const unsafe = [
      "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "//example.com",
      "https://u:s@example.com/", "http://localhost/a", "http://127.0.0.1/",
      "http://169.254.169.254/", `${EX}/\npath`, `${EX}/\\path`,
    ];
    for (const u of unsafe) expect(sanitize([srcOf(u)])).toEqual([]);

    const base = [srcOf(`${EX}/g`, "a"), srcOf(`${EX}/g?l=1`, "b"), srcOf("https://o.example.com/", "c")];
    expect(ids(`[d](${EX}/g)`, base)).toEqual(["a"]);
    expect([cited(`${EX}/g.evil`, base), cited("[x](https://inv.example.com/)", base)]).toEqual([[], []]);
    const cx = [
      srcOf(`${EX}/G_(t)`, "a"), srcOf(`${EX}/?a=1&b=2`, "b"),
      srcOf(`${EX}/ref`, "c"), srcOf(`${EX}/auto`, "d"),
    ];
    const md = `[g](${EX}/G_(t) "T")\n\n[q](<${EX}/?a=1&amp;b=2>)\n\n[r][ref]\n\n[ref]: ${EX}/ref\n\n<${EX}/auto>`;
    expect(ids(md, cx)).toEqual(["a", "b", "c", "d"]);
    expect([ids(`[g](${EX}/G_\\(t\\))`, cx), ids(`[ref]\n\n[ref]: ${EX}/ref`, cx)]).toEqual([["a"], ["c"]]);

    const u = `${EX}/a`;
    const nonLinks = [
      `\`[x](${u})\``, `\`\`\`md\n[x](${u})\n\`\`\``, `~~~md\n[x](${u})\n~~~`, `    [x](${u})`,
      `![i](${u})`, `![i](<${u}>)`, `[u]: ${u}`, "[source:source-1]", `\\[x](${u})`,
    ];
    for (const t of nonLinks) expect(cited(t, [srcOf(u)])).toEqual([]);
  });

  it("executes web_search tool and preserves citations across durable history", async () => {
    const search = vi.fn(async () => ({ query: "d", planId: "s1", planName: "T1", sources: [src], attempts: [] }));
    const t1 = createWebSearchTool(() => ({ search }) as unknown as KuloSearch);
    const ok = await t1.execute(
      { query: "d", max_results: 3, include_domains: ["example.com"], time_range: "week" },
      {} as ToolExecutionApi,
      BG,
    );
    expect(search).toHaveBeenCalledWith({
      query: "d", maxResults: 3, includeDomains: ["example.com"], excludeDomains: undefined, timeRange: "week",
    }, undefined);
    expect(ok.details).toMatchObject({ sources: [src] });
    expect(ok.output?.[0]).toMatchObject({ text: expect.stringContaining("Cite supporting sources") });

    const fl: SearchFailure = {
      kind: "auth", message: "认证失败", upstreamStatus: 401,
      upstreamCode: "invalid_api_key", requestId: "r1", retryable: false,
    };
    const at = [{ planId: "a1", name: "T1", error: fl.message, failure: fl }];
    const fn = vi.fn(async () => { throw new SearchError(502, "search_all_failed", fl.message, fl, at); });
    const er = await createWebSearchTool(() => ({ search: fn }) as unknown as KuloSearch)
      .execute({ query: "d" }, {} as ToolExecutionApi, BG);
    expect([er.isError, JSON.stringify(er).includes("apiKey")]).toEqual([true, false]);
    expect(er.details).toMatchObject({ failure: fl, attempts: at });

    const res = mkR(src, 2, { searchSuggestions: "<div>S</div>" });
    expect(lastSrc(JSON.parse(JSON.stringify([mkU(), res, mkA(cite)])))).toEqual([src]);
    expect(lastSrc([mkU(), res, mkA("None.")])).toBeUndefined();
    const pub = mkE(3, "kulo.content_publication", undefined, {
      parts: [{ type: "markdown", partId: "b", text: cite }], fallbackText: "P",
    });
    expect(disp([mkU(), res, pub]).at(-1)).toMatchObject({ sources: [src], searchSuggestions: ["<div>S</div>"] });
    const bad = mkR(src);
    (bad.model![0] as unknown as { isError: boolean }).isError = true;
    expect([lastSrc([mkU(), res, mkU(4), mkA(cite, 5)]), lastSrc([mkU(), bad, mkA(cite)])])
      .toEqual([undefined, undefined]);
    const wRel = mkE(2, "kulo.worker_relay", undefined, {
      ticketId: "t", title: "R", role: "researcher", state: "ready",
      summary: "F", deliverable: cite, question: null, sources: [src],
    });
    expect(lastSrc([mkU(), wRel, mkA(cite)])).toEqual([src]);

    const h1 = new SearchEvidenceHistory();
    h1.projectionEntries([
      mkU(1), res,
      { ...mkE(3, "kulo.worker_relay"), data: { summary: "secret-rel", sources: [] } } as unknown as EntryRecord,
    ]);
    expect(JSON.stringify(h1.projectionEntries([mkA(cite, 200)]).slice(0, -1))).not.toContain("secret-rel");
    expect(proj(h1, [mkA(cite, 200)])[0]?.sources).toEqual([src]);

    const nat = mkNat("stop", { kuloSearchSuggestions: ["<div>N</div>"] });
    const h2 = new SearchEvidenceHistory();
    expect(proj(h2, [mkU(1), nat]).at(-1)).toMatchObject({ sources: [src], searchSuggestions: ["<div>N</div>"] });
    expect([proj(h2, [mkA(cite, 200)])[0]?.sources, proj(h2, [mkU(201), mkA(cite, 202)]).at(-1)?.sources])
      .toEqual([[src], undefined]);
    for (const r of ["error", "aborted", "length"]) expect(lastSrc([mkU(1), mkNat(r)])).toBeUndefined();

    const h3 = new SearchEvidenceHistory();
    proj(h3, [mkU(1), res]);
    proj(h3, Array.from({ length: 180 }, (_, i) => mkE(i + 3, "pi.assistant", [{ role: "assistant", content: [], timestamp: 2 }])));
    expect(proj(h3, [mkA(cite, 200)])).toMatchObject([{ id: 200, sources: [src], searchSuggestions: ["<div>S</div>"] }]);

    const r1 = await restore(vi.fn().mockResolvedValue({ items: [nat, mkU(1)] }));
    expect([JSON.stringify(r1.pref).includes("secret-ans"), proj(r1.h, [mkA(cite, 200)])[0]?.sources])
      .toEqual([false, [src]]);
    const paged = vi.fn()
      .mockResolvedValueOnce({ items: [mkE(170, "pi.assistant", [])], next: "p2" })
      .mockResolvedValueOnce({ items: [res, mkU(1)], next: "old" });
    const r2 = await restore(paged);
    expect([paged.mock.calls.length, /secret-req|secret-page/.test(JSON.stringify(r2.pref))]).toEqual([2, false]);
    expect(proj(r2.h, [mkA(cite, 200)])[0]?.sources).toEqual([src]);
    const r3 = await restore(vi.fn().mockResolvedValue({ items: [mkU(180), res, mkU(1)] }));
    expect(proj(r3.h, [mkA(cite, 200)])[0]?.sources).toBeUndefined();
  });
});
