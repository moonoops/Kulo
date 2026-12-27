import { stripTrackingSearchParams, type WebSource } from "@kulo/protocol";

export interface IndexedWebSource {
  id: string; index: number; url: string; domain: string; siteLabel: string; showIndex: boolean; title: string; snippet?: string;
}
const parseMap = (s: string) => Object.fromEntries(s.split("|").map((p) => p.split("=")));
const EXACT_SITES: Record<string, string> = parseMap("cj.sina.com.cn=新浪财经|finance.sina.com.cn=新浪财经|tech.sina.com.cn=新浪科技|news.sina.com.cn=新浪科技|developer.mozilla.org=MDN");
const SUFFIX_SITES: Record<string, string> = parseMap(
  "sina.com.cn=新浪|sohu.com=搜狐|ifeng.com=凤凰网|163.com=网易|qq.com=腾讯网|zhihu.com=知乎|ithome.com=IT之家|36kr.com=36氪|thepaper.cn=澎湃新闻|cls.cn=财联社|wallstreetcn.com=华尔街见闻|eastmoney.com=东方财富|caixin.com=财新|huxiu.com=虎嗅|sspai.com=少数派|bilibili.com=哔哩哔哩|weibo.com=微博|baidu.com=百度|jd.com=京东|apple.com=Apple|github.com=GitHub|wikipedia.org=Wikipedia|reuters.com=Reuters|bloomberg.com=Bloomberg|techcrunch.com=TechCrunch|theverge.com=The Verge|macrumors.com=MacRumors|9to5mac.com=9to5Mac|openai.com=OpenAI|anthropic.com=Anthropic|google.com=Google|heroui.com=HeroUI",
);

export function safeSourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4_096 || /[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
  const rawHost = url.hostname.toLowerCase();
  if (!rawHost.startsWith("[") && (rawHost.startsWith(".") || rawHost.includes(".."))) return undefined;
  const host = rawHost.replace(/\.+$/, "");
  if (!host || host === "localhost" || /\.(?:localhost|local|internal|home|lan)$/.test(host)) return undefined;
  if (host.startsWith("[")) {
    if (/^\[(?:::|::1|::ffff:|f[cd]|fe[89ab]|ff)/.test(host)) return undefined;
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) return undefined;
  }
  stripTrackingSearchParams(url);
  return url.toString();
}

export function extractSourceDomain(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, ""); } catch { return url; }
}

export function formatSourceSiteLabel(domain: string): string {
  const clean = domain.toLowerCase().replace(/^www\./, "");
  if (Object.hasOwn(EXACT_SITES, clean)) return EXACT_SITES[clean]!;
  for (let d = clean; d; ) {
    if (Object.hasOwn(SUFFIX_SITES, d)) return SUFFIX_SITES[d]!;
    const dot = d.indexOf(".");
    d = dot < 0 ? "" : d.slice(dot + 1);
  }
  return clean;
}

export function indexMessageSources(sources: readonly WebSource[] | undefined): IndexedWebSource[] {
  if (!sources?.length) return [];
  const seen = new Set<string>();
  const raw: Array<Omit<IndexedWebSource, "showIndex">> = [];
  const counts = new Map<string, number>();
  for (const s of sources.slice(0, 40)) {
    const url = safeSourceUrl(s.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const domain = extractSourceDomain(url);
    const siteLabel = formatSourceSiteLabel(domain);
    const title = typeof s.title === "string" ? s.title.trim().slice(0, 300) : "";
    const snippet = typeof s.snippet === "string" ? s.snippet.replace(/\s+/g, " ").trim().slice(0, 180) || undefined : undefined;
    counts.set(siteLabel, (counts.get(siteLabel) ?? 0) + 1);
    raw.push({ id: s.id, index: raw.length + 1, url, domain, siteLabel, title: title || domain, ...(snippet ? { snippet } : {}) });
  }
  return raw.map((item) => ({ ...item, showIndex: (counts.get(item.siteLabel) ?? 0) > 1 }));
}

export const summarizeSourceSites = (sources: readonly IndexedWebSource[]): string => [...new Set(sources.map((s) => s.siteLabel))].join(" · ");
const normLabel = (text: string) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

export function shouldRenderCitationPill({ source, linkText, citationKind }: { source: IndexedWebSource; linkText: string; citationKind?: string }): boolean {
  if (citationKind === "group" || citationKind === "trailing") return true;
  const trimmed = linkText.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^\[?\d{1,3}\]?$/.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (lower === source.domain || lower === source.siteLabel.toLowerCase()) return true;
  const nt = normLabel(trimmed);
  const nTitle = normLabel(source.title);
  return Boolean(nt && nTitle && (nt === nTitle || (nt.length >= 6 && nTitle.includes(nt)) || (nTitle.length >= 6 && nt.includes(nTitle))));
}

interface MdastNode { type: string; value?: string; url?: string; children?: MdastNode[]; data?: { hProperties?: Record<string, unknown>; [key: string]: unknown } }
const SEP_RE = /^[\s、,，;；·/|]*$/;
const BEFORE_RE = /(?:\s|[、,，;；：:（(\[【—–-]|。|\.|\)|）)$/;
const AFTER_RE = /^[ \t]*(?:[。！？.!?;；,，、）)\]\n]|$)/;
const isText = (n?: MdastNode): n is MdastNode & { value: string } => n?.type === "text" && typeof n.value === "string";
const markCitation = (n: MdastNode, kind: "group" | "trailing") => { n.data = { ...n.data, hProperties: { ...(n.data?.hProperties ?? {}), "data-kulo-citation": kind } }; };
const isSourceLink = (n: MdastNode | undefined, map: ReadonlyMap<string, IndexedWebSource>) =>
  Boolean(n?.type === "link" && typeof n.url === "string" && map.has(safeSourceUrl(n.url) ?? ""));

function processCitationChildren(children: MdastNode[], sourceMap: ReadonlyMap<string, IndexedWebSource>) {
  for (let i = 0; i < children.length; i++) {
    const opener = children[i];
    const openMatch = isText(opener) ? /([\n \t]*)([（(])[ \t]*$/.exec(opener.value) : null;
    if (!opener || !openMatch) continue;
    const closeChar = openMatch[2] === "（" ? "）" : ")";
    const links: number[] = [];
    const seps: number[] = [];
    let cur = i + 1;
    let valid = true;
    for (; cur < children.length; cur++) {
      const node = children[cur]!;
      if (isSourceLink(node, sourceMap)) links.push(cur);
      else if (isText(node) && links.length && node.value.trimStart().startsWith(closeChar)) break;
      else if (isText(node) && links.length && SEP_RE.test(node.value)) seps.push(cur);
      else {
        valid = false;
        break;
      }
    }
    const closer = valid && links.length ? children[cur] : undefined;
    const closeMatch = isText(closer) ? new RegExp(`^[ \\t]*\\${closeChar}`).exec(closer.value) : null;
    if (!closer || !closeMatch) continue;
    const prefix = opener.value!.slice(0, openMatch.index);
    let rest = closer.value!.slice(closeMatch[0].length);
    const stop = /^[。！？.!?;；]/.exec(rest)?.[0];
    if (prefix && stop && !/[。！？.!?;；]$/.test(prefix)) {
      opener.value = `${prefix}${stop}`;
      rest = rest.slice(stop.length);
    } else opener.value = prefix ? (openMatch[1]?.includes("\n") ? `${prefix} ` : prefix) : "";
    seps.forEach((idx) => { children[idx]!.value = ""; });
    links.forEach((idx) => markCitation(children[idx]!, "group"));
    closer.value = rest;
    i = cur - 1;
  }
  for (let i = children.length - 1; i >= 0; i--) if (children[i]?.type === "text" && !children[i]!.value) children.splice(i, 1);
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    const prev = children[i - 1];
    const next = children[i + 1];
    if (!isSourceLink(node, sourceMap) || node?.data?.hProperties?.["data-kulo-citation"]) continue;
    if ((!prev || isSourceLink(prev, sourceMap) || (isText(prev) && BEFORE_RE.test(prev.value)))
      && (!next || isSourceLink(next, sourceMap) || (isText(next) && AFTER_RE.test(next.value))) && node) markCitation(node, "trailing");
  }
}

export function remarkSourceCitations(sourceMap: ReadonlyMap<string, IndexedWebSource>) {
  return () => (tree: MdastNode) => {
    if (!sourceMap.size) return;
    const walk = (node: MdastNode) => {
      if (node.type === "code" || node.type === "inlineCode" || !Array.isArray(node.children)) return;
      processCitationChildren(node.children, sourceMap);
      node.children.forEach(walk);
    };
    walk(tree);
  };
}
