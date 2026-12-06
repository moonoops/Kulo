import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { SearchPlanView, WebPageResult, WebSearchInput, WebSource } from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import * as mcp from "./search-mcp.js";
import { normalizeWebSourceUrl, validatePublicWebUrl, webSourceId } from "./web-content.js";

type Obj = Record<string, unknown>;
export interface SearchAdapterResult { answer?: string; sources: WebSource[] }
export interface SearchAdapterOptions extends mcp.SearchMcpOptions { plan: SearchPlanView; input: WebSearchInput }

const MAX_RESULT_CHARS = 200_000;
const MAX_PAGE_CHARS = 48_000;
const BRAVE_RANGE = { day: "pd", week: "pw", month: "pm", year: "py" } as const;
const fail = mcp.searchAdapterFailure;
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asText = (v: unknown, max = 12_000) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function contents(res: mcp.SearchMcpResult): string[] {
  const out = res.content.filter((p) => p.type === "text").map((p) => p.text);
  if (out.reduce((s, v) => s + v.length, 0) > MAX_RESULT_CHARS || asRecord(res.structuredContent)?.truncated === true) throw fail("upstream");
  return out;
}

function structured(res: mcp.SearchMcpResult): Obj | undefined {
  const out = contents(res);
  if (res.structuredContent && JSON.stringify(res.structuredContent).length > MAX_RESULT_CHARS) throw fail("upstream");
  if (res.structuredContent) return asRecord(res.structuredContent);
  if (out.length === 1) {
    try {
      return asRecord(JSON.parse(out[0]!));
    } catch {
      /* labeled text */
    }
  }
  return undefined;
}

function toSources(values: unknown[], input: WebSearchInput): WebSource[] {
  const out = new Map<string, WebSource>();
  const matchesDomain = (url: string, domain: string) => {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    const target = domain.toLowerCase().replace(/^\*\./, "");
    return host === target || host.endsWith(`.${target}`);
  };
  let valid = 0;
  for (const v of values) {
    const item = asRecord(v);
    const url = item && !item.error ? normalizeWebSourceUrl(item.url ?? item.uri) : undefined;
    if (!item || !url) continue;
    valid++;
    const incMiss = input.includeDomains?.length && !input.includeDomains.some((d) => matchesDomain(url, d));
    if (incMiss || input.excludeDomains?.some((d) => matchesDomain(url, d)) || out.has(url)) continue;
    const hl = asArr(item.highlights).join("\n");
    out.set(url, compact({
      id: webSourceId(url), url, title: asText(item.title, 500) ?? new URL(url).hostname,
      snippet: asText(item.snippet ?? item.description ?? item.content ?? hl, 2000),
      content: asText(item.raw_content ?? item.text ?? item.content ?? hl),
      publishedAt: asText(item.published_date ?? item.publishedDate, 100), fetchedAt: Date.now(),
    }));
  }
  if (values.length && !valid) throw fail("ungrounded");
  return [...out.values()].slice(0, Math.max(1, Math.min(input.maxResults ?? 5, 10)));
}

function callTool(session: mcp.SearchMcpSession, names: readonly string[], build: (t: Tool) => Obj) {
  const target = names.map((n) => session.tools.find((c) => c.name === n)).find(Boolean);
  if (!target) throw fail("unsupported_tool");
  const props = asRecord(target.inputSchema.properties) ?? {};
  const args = Object.fromEntries(Object.entries(build(target)).filter(
    ([k, v]) => v !== undefined && (Object.hasOwn(props, k) || target.inputSchema.additionalProperties !== false),
  ));
  if (asArr(target.inputSchema.required).some((k) => typeof k === "string" && !Object.hasOwn(args, k))) throw fail("unsupported_tool");
  return session.call(target.name, args);
}

function labeledResults(value: string, adapter: "exa" | "tavily"): Obj[] {
  if (adapter === "tavily" && !value.includes("Detailed Results:")) return [];
  const body = adapter === "tavily" ? value.slice(value.indexOf("Detailed Results:") + 17) : value;
  return body.split(/\n(?=Title: )|\n\n(?=URL: )/).flatMap((block) => {
    const hdr = /^\s*(?:Title: ([^\n]+)\n)?(?:ID: [^\n]*\n)?URL: (https?:\/\/[^\s]+)\n?/.exec(block);
    if (!hdr || (adapter === "exa" && !hdr[1])) return [];
    const rest = block.slice(hdr[0].length).replace(/\n\n---\s*$/, "");
    const pub = /^Published: ([^\n]+)/m.exec(rest)?.[1];
    const snip = /^(?:Content:|Highlights:|Text:)\s*([\s\S]*)/m.exec(rest)?.[1];
    return [compact({
      title: hdr[1], url: hdr[2], publishedDate: pub && pub !== "N/A" ? pub : undefined,
      content: snip?.replace(/\nRaw Content:[\s\S]*$/, ""), raw_content: /^Raw Content:\s*([\s\S]*)/m.exec(rest)?.[1],
    })];
  });
}

function parseLabeledOrJson(res: mcp.SearchMcpResult, adapter: "exa" | "tavily"): unknown[] {
  const data = structured(res);
  if (data && Array.isArray(data.results)) return data.results;
  const blocks = contents(res);
  const out = blocks.flatMap((v) => labeledResults(v, adapter));
  const emptyOk = blocks.some((v) =>
    /no (?:search )?results(?: found)?/i.test(v) || (adapter === "tavily" && v.includes("Detailed Results:") && !v.split("Detailed Results:")[1]?.trim()));
  if (!out.length && !emptyOk) throw fail("upstream");
  return out;
}

function braveResults(res: mcp.SearchMcpResult): unknown[] {
  const data = structured(res), g = asRecord(data?.grounding);
  if (g && Array.isArray(g.generic)) {
    const meta = asRecord(data?.sources);
    const items = [...g.generic, ...asArr(g.map), ...(asRecord(g.poi) ? [g.poi] : [])];
    return items.map((v) => {
      const e = asRecord(v) ?? {};
      const details = typeof e.url === "string" ? asRecord(meta?.[e.url]) : undefined;
      return { ...e, content: asArr(e.snippets).filter((s) => typeof s === "string").join("\n\n"), published_date: asArr(details?.age)[1] };
    });
  }
  if (Array.isArray(data?.results)) return data.results;
  const blocks = contents(res);
  const entries = blocks.flatMap((v) => {
    try {
      const p = asRecord(JSON.parse(v));
      return p ? [p] : [];
    } catch {
      return [];
    }
  });
  if (blocks.length && !entries.length) throw fail("upstream");
  return entries;
}

async function duckResults(session: mcp.SearchMcpSession, res: mcp.SearchMcpResult): Promise<unknown[]> {
  const data = structured(res);
  if (data && Array.isArray(data.queries)) return data.queries.flatMap((q) => asArr(asRecord(q)?.results));
  if (data && Array.isArray(data.results)) return data.results;
  const raw = contents(res).join("\n");
  if (!/^\*\*Provider:\*\* duckduckgo\b/m.test(raw)) throw fail("upstream");
  const err = /^Error: (.+)/m.exec(raw)?.[1];
  if (err) throw mcp.classifySearchMcpError(err);
  if (/No results found\./.test(raw)) return [];
  const id = /Full search results are stored as responseId "([A-Za-z0-9_-]+)"/.exec(raw)?.[1];
  if (id && session.tools.some((c) => c.name === "get_search_content")) {
    const full = contents(await session.call("get_search_content", { responseId: id, queryIndex: 0, offset: 0, limit: 100_000 })).join("\n");
    if (/^Error retrieving query /m.test(full)) throw mcp.classifySearchMcpError(full);
    if (/Showing chars \d+-\d+ of \d+/.test(full) || !/^## Results for: /m.test(full) || !/^\*\*Provider:\*\* duckduckgo\b/m.test(full)) {
      throw fail("upstream");
    }
    return full.split(/\n(?=### )/).flatMap((b) => {
      const m = /^### ([^\n]+)\n(https?:\/\/[^\s]+)(?:\n\n([\s\S]*))?$/.exec(b.trim());
      return m ? [{ title: m[1], url: m[2], content: m[3] }] : [];
    });
  }
  if (/truncat|Showing chars/i.test(raw)) throw fail("upstream");
  const out = [...raw.matchAll(/^\d+\. ([^\n]+)\n {3}(https?:\/\/[^\s]+)\s*$/gm)].map((m) => ({ title: m[1], url: m[2] }));
  if (!out.length) throw fail("upstream");
  return out;
}

export async function runSearchAdapter(options: SearchAdapterOptions): Promise<SearchAdapterResult> {
  return mcp.withSearchMcp(options, async (session) => {
    const { input } = options;
    const max = input.maxResults ?? 5, adapter = options.plan.adapter;
    let values: unknown[];
    if (adapter === "exa") {
      const hints = [
        input.includeDomains?.length ? `Only use ${input.includeDomains.join(", ")}.` : "",
        input.excludeDomains?.length ? `Exclude ${input.excludeDomains.join(", ")}.` : "",
        input.timeRange ? `Use sources from the past ${input.timeRange}.` : "",
      ].filter(Boolean).join(" ");
      values = parseLabeledOrJson(await callTool(session, ["web_search_exa"], () => ({
        query: input.query, numResults: max, objective: `Find reliable sources answering this query. ${hints}`.trim(),
      })), "exa");
    } else if (adapter === "tavily") {
      values = parseLabeledOrJson(await callTool(session, ["tavily_search", "tavily-search"], (t) => ({
        query: input.query, max_results: Math.max(Number(asRecord(asRecord(t.inputSchema.properties)?.max_results)?.minimum) || 1, max),
        search_depth: "basic", include_raw_content: false,
        include_domains: input.includeDomains, exclude_domains: input.excludeDomains, time_range: input.timeRange,
      })), "tavily");
    } else if (adapter === "brave") {
      const inc = input.includeDomains?.length ? `(${input.includeDomains.map((d) => `site:${d}`).join(" OR ")})` : "";
      const exc = (input.excludeDomains ?? []).map((d) => `-site:${d}`);
      values = braveResults(await callTool(session, ["brave_llm_context", "brave_web_search"], () => compact({
        query: [input.query, inc, ...exc].filter(Boolean).join(" "), count: max, maximum_number_of_urls: max,
        maximum_number_of_tokens: 8192, enable_source_metadata: true, extra_snippets: true,
        freshness: input.timeRange ? BRAVE_RANGE[input.timeRange] : undefined,
      })));
    } else {
      values = await duckResults(session, await callTool(session, ["web_search"], () => ({
        query: input.query, numResults: max, provider: "duckduckgo", includeContent: false,
        domainFilter: [...(input.includeDomains ?? []), ...(input.excludeDomains ?? []).map((d) => `-${d}`)],
        recencyFilter: input.timeRange, proxy: mcp.duckProxyForTarget("https://html.duckduckgo.com/html/"),
      })));
    }
    return { sources: toSources(values, input) };
  });
}

function pageFromRecord(value: unknown, requested: string): WebPageResult | undefined {
  const item = asRecord(value);
  if (!item || item.error || item.truncated === true || normalizeWebSourceUrl(item.url) !== requested) return undefined;
  const content = asText(item.raw_content ?? item.text ?? item.content, MAX_PAGE_CHARS + 1);
  if (!content) return undefined;
  const title = asText(item.title, 500) ?? /^#\s+([^\n]+)/m.exec(content)?.[1] ?? new URL(requested).hostname;
  return {
    url: requested, title, content: content.slice(0, MAX_PAGE_CHARS), truncated: content.length > MAX_PAGE_CHARS,
    sources: [{ id: webSourceId(requested), url: requested, title, snippet: content.slice(0, 600), fetchedAt: Date.now() }],
  };
}
const firstPage = (items: readonly unknown[], requested: string) =>
  items.reduce<WebPageResult | undefined>((found, item) => found ?? pageFromRecord(item, requested), undefined);

export async function fetchSearchPageAdapter(options: mcp.SearchMcpOptions, value: string): Promise<WebPageResult | undefined> {
  const url = validatePublicWebUrl(value).toString(), adapter = options.plan.adapter;
  if (adapter === "brave") return undefined;
  return mcp.withSearchMcp(options, async (session) => {
    const cfg = adapter === "exa" ? { names: ["web_fetch_exa"], params: { urls: [url], maxCharacters: MAX_PAGE_CHARS + 1 } }
      : adapter === "tavily" ? { names: ["tavily_extract", "tavily-extract"], params: { urls: [url], format: "markdown", extract_depth: "advanced", include_images: false } }
      : { names: ["fetch_content"], params: { url, mode: "readable", proxy: mcp.duckProxyForTarget(url) } };
    const res = await callTool(session, cfg.names, () => cfg.params);
    const data = structured(res);
    let page: WebPageResult | undefined;
    if (data) {
      page = firstPage([...asArr(data.results), ...asArr(data.urls)], url);
    } else {
      const raw = contents(res).join("\n");
      if (adapter === "tavily") page = firstPage(labeledResults(raw, "tavily"), url);
      else if (adapter === "exa") {
        const m = /^# ([^\n]+)\nURL: (https?:\/\/[^\s]+)\n(?:(?:Published|Author): [^\n]*\n)*\n([\s\S]+)$/.exec(raw.trim());
        page = m ? pageFromRecord({ title: m[1], url: m[2], text: m[3] }, url) : undefined;
      } else if (!/Showing \d+ of \d+ chars|truncated at the output limit/i.test(raw)) {
        const body = raw.replace(/\n---\nFull content is stored as responseId[\s\S]*$/, "").trim();
        if (body && !/^Error:|^## Fetched URLs/i.test(body)) page = pageFromRecord({ url, text: body }, url);
      }
    }
    if (page) return page;
    throw fail("upstream");
  });
}
