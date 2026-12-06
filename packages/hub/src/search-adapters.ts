import type { SearchPlanView, WebPageResult, WebSearchInput, WebSource } from "@kulo/protocol";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { compact, isRecord } from "./core/validation.js";
import { normalizeWebSourceUrl, validatePublicWebUrl, webSourceId } from "./web-content.js";
import {
  classifySearchMcpError, duckProxyForTarget, searchAdapterFailure as fail, withSearchMcp,
  type SearchMcpOptions, type SearchMcpResult, type SearchMcpSession,
} from "./search-mcp.js";

export { SearchAdapterError } from "./search-mcp.js";
export interface SearchAdapterResult { answer?: string; sources: WebSource[] }
export interface SearchAdapterOptions extends SearchMcpOptions { plan: SearchPlanView; input: WebSearchInput }

type Obj = Record<string, unknown>;
const MAX_RESULT_CHARS = 200_000, MAX_PAGE_CHARS = 48_000;
const BRAVE_RANGE = { day: "pd", week: "pw", month: "pm", year: "py" } as const;
const asObj = (v: unknown): Obj | undefined => isRecord(v) ? v : undefined;
const asArr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const asText = (v: unknown, max = 12_000) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

function contents(res: SearchMcpResult): string[] {
  const vals = res.content.filter((p) => p.type === "text").map((p) => p.text);
  if (vals.reduce((s, v) => s + v.length, 0) > MAX_RESULT_CHARS || asObj(res.structuredContent)?.truncated === true) throw fail("upstream");
  return vals;
}
function structured(res: SearchMcpResult): Obj | undefined {
  const vals = contents(res);
  if (res.structuredContent && JSON.stringify(res.structuredContent).length > MAX_RESULT_CHARS) throw fail("upstream");
  if (res.structuredContent) return asObj(res.structuredContent);
  if (vals.length === 1) { try { return asObj(JSON.parse(vals[0]!)); } catch { /* labeled text */ } }
  return undefined;
}
function toSource(raw: unknown): WebSource | undefined {
  const item = asObj(raw);
  if (!item || item.error) return undefined;
  const url = normalizeWebSourceUrl(item.url ?? item.uri);
  if (!url) return undefined;
  const hl = asArr(item.highlights).join("\n");
  return compact({
    id: webSourceId(url), url, title: asText(item.title, 500) ?? new URL(url).hostname,
    snippet: asText(item.snippet ?? item.description ?? item.content ?? hl, 2000),
    content: asText(item.raw_content ?? item.text ?? item.content ?? hl),
    publishedAt: asText(item.published_date ?? item.publishedDate, 100), fetchedAt: Date.now(),
  });
}
function domainMatches(url: string, domain: string): boolean {
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, ""), target = domain.toLowerCase().replace(/^\*\./, "");
  return host === target || host.endsWith(`.${target}`);
}
function toSources(values: unknown[], input: WebSearchInput): WebSource[] {
  const out = new Map<string, WebSource>();
  let valid = 0;
  for (const v of values) {
    const item = toSource(v);
    if (!item) continue;
    valid++;
    if ((input.includeDomains?.length && !input.includeDomains.some((d) => domainMatches(item.url, d)))
      || input.excludeDomains?.some((d) => domainMatches(item.url, d))) continue;
    if (!out.has(item.url)) out.set(item.url, item);
  }
  if (values.length && !valid) throw fail("ungrounded");
  return [...out.values()].slice(0, Math.max(1, Math.min(input.maxResults ?? 5, 10)));
}
function callTool(session: SearchMcpSession, names: readonly string[], build: (t: Tool) => Obj) {
  let target: Tool | undefined;
  for (const name of names) { target = session.tools.find((c) => c.name === name); if (target) break; }
  if (!target) throw fail("unsupported_tool");
  const props = asObj(target.inputSchema.properties) ?? {};
  const args = Object.fromEntries(Object.entries(build(target)).filter(([k, v]) => v !== undefined && (Object.hasOwn(props, k) || target.inputSchema.additionalProperties !== false)));
  if (asArr(target.inputSchema.required).some((k) => typeof k === "string" && !Object.hasOwn(args, k))) throw fail("unsupported_tool");
  return session.call(target.name, args);
}

/** Parse only the documented Title/URL records, never arbitrary links embedded in prose. */
function labeledResults(value: string, adapter: "exa" | "tavily"): Obj[] {
  if (adapter === "tavily" && !value.includes("Detailed Results:")) return [];
  const body = adapter === "tavily" ? value.slice(value.indexOf("Detailed Results:") + 17) : value;
  return body.split(/\n(?=Title: )|\n\n(?=URL: )/).flatMap((block) => {
    const hdr = /^\s*(?:Title: ([^\n]+)\n)?(?:ID: [^\n]*\n)?URL: (https?:\/\/[^\s]+)\n?/.exec(block);
    if (!hdr || (adapter === "exa" && !hdr[1])) return [];
    const rest = block.slice(hdr[0].length).replace(/\n\n---\s*$/, "");
    const pub = /^Published: ([^\n]+)/m.exec(rest)?.[1], snip = /^(?:Content:|Highlights:|Text:)\s*([\s\S]*)/m.exec(rest)?.[1];
    return [compact({ title: hdr[1], url: hdr[2], publishedDate: pub && pub !== "N/A" ? pub : undefined, content: snip?.replace(/\nRaw Content:[\s\S]*$/, ""), raw_content: /^Raw Content:\s*([\s\S]*)/m.exec(rest)?.[1] })];
  });
}

function parseLabeledOrJson(res: SearchMcpResult, adapter: "exa" | "tavily"): unknown[] {
  const data = structured(res);
  if (data && Array.isArray(data.results)) return data.results;
  const blocks = contents(res), vals = blocks.flatMap((v) => labeledResults(v, adapter));
  const emptyOk = blocks.some((v) => /no (?:search )?results(?: found)?/i.test(v) || (adapter === "tavily" && v.includes("Detailed Results:") && !v.split("Detailed Results:")[1]?.trim()));
  if (!vals.length && !emptyOk) throw fail("upstream");
  return vals;
}

function braveResults(res: SearchMcpResult): unknown[] {
  const data = structured(res), g = asObj(data?.grounding);
  if (g && Array.isArray(g.generic)) {
    const meta = asObj(data?.sources);
    return [...g.generic, ...asArr(g.map), ...(asObj(g.poi) ? [g.poi] : [])].map((v) => {
      const e = asObj(v) ?? {}, details = typeof e.url === "string" ? asObj(meta?.[e.url]) : undefined;
      return { ...e, content: asArr(e.snippets).filter((s) => typeof s === "string").join("\n\n"), published_date: asArr(details?.age)[1] };
    });
  }
  if (Array.isArray(data?.results)) return data.results;
  const blocks = contents(res);
  if (!blocks.length) return [];
  const entries = blocks.flatMap((v) => { try { const p = asObj(JSON.parse(v)); return p ? [p] : []; } catch { return []; } });
  if (!entries.length) throw fail("upstream");
  return entries;
}

async function duckResults(session: SearchMcpSession, res: SearchMcpResult): Promise<unknown[]> {
  const data = structured(res);
  if (data && Array.isArray(data.queries)) return data.queries.flatMap((q) => asArr(asObj(q)?.results));
  if (data && Array.isArray(data.results)) return data.results;
  const raw = contents(res).join("\n");
  if (!/^\*\*Provider:\*\* duckduckgo\b/m.test(raw)) throw fail("upstream");
  const err = /^Error: (.+)/m.exec(raw)?.[1];
  if (err) throw classifySearchMcpError(err);
  if (/No results found\./.test(raw)) return [];
  const id = /Full search results are stored as responseId "([A-Za-z0-9_-]+)"/.exec(raw)?.[1];
  if (id && session.tools.some((c) => c.name === "get_search_content")) {
    const full = contents(await session.call("get_search_content", { responseId: id, queryIndex: 0, offset: 0, limit: 100_000 })).join("\n");
    if (/^Error retrieving query /m.test(full)) throw classifySearchMcpError(full);
    if (/Showing chars \d+-\d+ of \d+/.test(full) || !/^## Results for: /m.test(full) || !/^\*\*Provider:\*\* duckduckgo\b/m.test(full)) throw fail("upstream");
    return full.split(/\n(?=### )/).flatMap((b) => { const m = /^### ([^\n]+)\n(https?:\/\/[^\s]+)(?:\n\n([\s\S]*))?$/.exec(b.trim()); return m ? [{ title: m[1], url: m[2], content: m[3] }] : []; });
  }
  if (/truncat|Showing chars/i.test(raw)) throw fail("upstream");
  const vals = [...raw.matchAll(/^\d+\. ([^\n]+)\n {3}(https?:\/\/[^\s]+)\s*$/gm)].map((m) => ({ title: m[1], url: m[2] }));
  if (!vals.length) throw fail("upstream");
  return vals;
}

export async function runSearchAdapter(options: SearchAdapterOptions): Promise<SearchAdapterResult> {
  return withSearchMcp(options, async (session) => {
    const { input } = options, max = input.maxResults ?? 5, adapter = options.plan.adapter;
    let values: unknown[];
    if (adapter === "exa") {
      const extra = [input.includeDomains?.length ? `Only use ${input.includeDomains.join(", ")}.` : "", input.excludeDomains?.length ? `Exclude ${input.excludeDomains.join(", ")}.` : "", input.timeRange ? `Use sources from the past ${input.timeRange}.` : ""].filter(Boolean).join(" ");
      values = parseLabeledOrJson(await callTool(session, ["web_search_exa"], () => ({ query: input.query, objective: `Find reliable sources answering this query. ${extra}`.trim(), numResults: max })), "exa");
    } else if (adapter === "tavily") {
      values = parseLabeledOrJson(await callTool(session, ["tavily_search", "tavily-search"], (t) => ({
        query: input.query, max_results: Math.max(Number(asObj(asObj(t.inputSchema.properties)?.max_results)?.minimum) || 1, max),
        search_depth: "basic", include_raw_content: false, include_domains: input.includeDomains, exclude_domains: input.excludeDomains, time_range: input.timeRange,
      })), "tavily");
    } else if (adapter === "brave") {
      const query = [input.query, input.includeDomains?.length ? `(${input.includeDomains.map((d) => `site:${d}`).join(" OR ")})` : "", ...(input.excludeDomains ?? []).map((d) => `-site:${d}`)].filter(Boolean).join(" ");
      values = braveResults(await callTool(session, ["brave_llm_context", "brave_web_search"], () => compact({
        query, count: max, maximum_number_of_urls: max, maximum_number_of_tokens: 8192,
        enable_source_metadata: true, extra_snippets: true, freshness: input.timeRange ? BRAVE_RANGE[input.timeRange] : undefined,
      })));
    } else {
      values = await duckResults(session, await callTool(session, ["web_search"], () => ({
        query: input.query, numResults: max, provider: "duckduckgo", includeContent: false,
        domainFilter: [...(input.includeDomains ?? []), ...(input.excludeDomains ?? []).map((d) => `-${d}`)],
        recencyFilter: input.timeRange, proxy: duckProxyForTarget("https://html.duckduckgo.com/html/"),
      })));
    }
    return { sources: toSources(values, input) };
  });
}

function pageFromRecord(value: unknown, requested: string): WebPageResult | undefined {
  const item = asObj(value);
  if (!item || item.error || item.truncated === true || normalizeWebSourceUrl(item.url) !== requested) return undefined;
  const content = asText(item.raw_content ?? item.text ?? item.content, MAX_PAGE_CHARS + 1);
  if (!content) return undefined;
  const title = asText(item.title, 500) ?? /^#\s+([^\n]+)/m.exec(content)?.[1] ?? new URL(requested).hostname;
  return {
    url: requested, title, content: content.slice(0, MAX_PAGE_CHARS), truncated: content.length > MAX_PAGE_CHARS,
    sources: [{ id: webSourceId(requested), url: requested, title, snippet: content.slice(0, 600), fetchedAt: Date.now() }],
  };
}

export async function fetchSearchPageAdapter(options: SearchMcpOptions, value: string): Promise<WebPageResult | undefined> {
  const url = validatePublicWebUrl(value).toString();
  if (options.plan.adapter === "brave") return undefined;
  return withSearchMcp(options, async (session) => {
    const adapter = options.plan.adapter;
    const names = adapter === "exa" ? ["web_fetch_exa"] : adapter === "tavily" ? ["tavily_extract", "tavily-extract"] : ["fetch_content"];
    const params = adapter === "exa" ? { urls: [url], maxCharacters: MAX_PAGE_CHARS + 1 }
      : adapter === "tavily" ? { urls: [url], format: "markdown", extract_depth: "advanced", include_images: false }
      : { url, mode: "readable", proxy: duckProxyForTarget(url) };
    const res = await callTool(session, names, () => params), data = structured(res);
    if (data) { for (const e of [...asArr(data.results), ...asArr(data.urls)]) { const p = pageFromRecord(e, url); if (p) return p; } throw fail("upstream"); }
    const raw = contents(res).join("\n");
    if (adapter === "tavily") { for (const e of labeledResults(raw, "tavily")) { const p = pageFromRecord(e, url); if (p) return p; } }
    else if (adapter === "exa") {
      const m = /^# ([^\n]+)\nURL: (https?:\/\/[^\s]+)\n(?:(?:Published|Author): [^\n]*\n)*\n([\s\S]+)$/.exec(raw.trim());
      const p = m ? pageFromRecord({ title: m[1], url: m[2], text: m[3] }, url) : undefined;
      if (p) return p;
    } else {
      if (/Showing \d+ of \d+ chars|truncated at the output limit/i.test(raw)) throw fail("upstream");
      const body = raw.replace(/\n---\nFull content is stored as responseId[\s\S]*$/, "").trim();
      const p = body && !/^Error:|^## Fetched URLs/i.test(body) ? pageFromRecord({ url, text: body }, url) : undefined;
      if (p) return p;
    }
    throw fail("upstream");
  });
}
