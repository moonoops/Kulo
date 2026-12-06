import type { WebSource } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { normalizeWebSourceUrl } from "./web-content.js";

const cleanText = (v: unknown, lim: number) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, lim) || undefined : undefined;
const refKey = (v: string) => v.replace(/\s+/g, " ").trim().toLowerCase();

export function sanitizeSearchSources(value: unknown, opts?: { allowPrivateNetwork?: boolean }): WebSource[] {
  if (!Array.isArray(value)) return [];
  const out: WebSource[] = [], seen = new Set<string>();
  for (const raw of value.slice(0, 100)) {
    if (!isRecord(raw)) continue;
    const url = typeof raw.url === "string" ? normalizeWebSourceUrl(raw.url, opts) : undefined;
    const id = typeof raw.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(raw.id) ? raw.id : undefined;
    const title = cleanText(raw.title, 300);
    if (!url || !id || !title || seen.has(url)) continue;
    seen.add(url);
    out.push(compact({
      id, title, url, snippet: cleanText(raw.snippet, 2_000), publishedAt: cleanText(raw.publishedAt, 100),
      content: typeof raw.content === "string" ? raw.content.slice(0, 24_000) : undefined,
      fetchedAt: typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) && raw.fetchedAt >= 0 ? raw.fetchedAt : undefined,
    }));
    if (out.length === 40) break;
  }
  return out;
}

export function nativeSearchEvidence(value: unknown): { sources: WebSource[]; searchSuggestions: string[] } {
  if (!isRecord(value) || value.role !== "assistant" || ["error", "aborted", "length"].includes(String(value.stopReason))) return { sources: [], searchSuggestions: [] };
  const sources = sanitizeSearchSources(value.kuloSearchSources);
  const searchSuggestions = sources.length && Array.isArray(value.kuloSearchSuggestions)
    ? value.kuloSearchSuggestions.filter((x): x is string => typeof x === "string" && x.length <= 24_000).slice(-4) : [];
  return { sources, searchSuggestions };
}

function isEscaped(s: string, idx: number): boolean {
  let n = 0;
  for (let i = idx - 1; i >= 0 && s[i] === "\\"; i--) n++;
  return n % 2 === 1;
}

function withoutCode(value: string): string {
  let fence: { mark: string; length: number } | undefined;
  const lines = value.slice(0, 200_000).split("\n").map((line) => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (m?.[1]?.[0] === fence.mark && m[1].length >= fence.length && !m[2]?.trim()) fence = undefined; return ""; }
    if (m) { fence = { mark: m[1]![0]!, length: m[1]!.length }; return ""; }
    return /^(?: {4}|\t)/.test(line) ? "" : line;
  }).join("\n");
  const ticks = [...lines.matchAll(/`+/g)], following = new Map<number, number>(), next = new Array<number>(ticks.length).fill(-1);
  for (let i = ticks.length - 1; i >= 0; i--) { const len = ticks[i]![0].length; next[i] = following.get(len) ?? -1; following.set(len, i); }
  let out = "", off = 0;
  for (let i = 0; i < ticks.length; i++) {
    const close = next[i]!;
    if (close < 0) continue;
    out += lines.slice(off, ticks[i]!.index); off = ticks[close]!.index + ticks[close]![0].length; i = close;
  }
  return out + lines.slice(off);
}

function closingBracket(s: string, start: number): number {
  for (let i = start + 1, d = 1; i < s.length; i++) {
    if (isEscaped(s, i)) continue;
    if (s[i] === "[") d++;
    if (s[i] === "]" && --d === 0) return i;
  }
  return -1;
}

function destination(s: string, start: number): { url: string; end: number } | undefined {
  let i = start, raw = "";
  const skipWs = () => { while (i < s.length && /\s/.test(s[i]!)) i++; };
  skipWs();
  if (s[i] === "<") { const end = s.indexOf(">", i + 1); if (end < 0) return undefined; raw = s.slice(i + 1, end); i = end + 1; }
  else {
    let depth = 0;
    for (; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === "\\" && /[\\()]/.test(s[i + 1] ?? "")) { raw += s[++i]; continue; }
      if (ch === "(" && ++depth > 16) return undefined;
      if (ch === ")") { if (depth === 0) break; depth--; }
      if (/\s/.test(ch)) break;
      raw += ch;
    }
    if (depth !== 0) return undefined;
  }
  skipWs();
  if (s[i] === '"' || s[i] === "'") {
    const q = s[i++]!;
    while (i < s.length && (s[i] !== q || isEscaped(s, i))) i++;
    if (s[i++] !== q) return undefined;
    skipWs();
  }
  return s[i] === ")" ? { url: raw, end: i } : undefined;
}

function citedUrls(markdown: string, opts?: { allowPrivateNetwork?: boolean }): Set<string> {
  const urls = new Set<string>(), refs = new Map<string, string>();
  const add = (raw?: string) => { const u = raw ? normalizeWebSourceUrl(raw.replace(/&amp;/g, "&"), opts) : undefined; if (u) urls.add(u); };
  const value = withoutCode(markdown).replace(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))[^\n]*$/gm, (_l, label: string, angle?: string, bare?: string) => {
    const k = refKey(label); if (!refs.has(k)) refs.set(k, angle ?? bare ?? ""); return "";
  });
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "<" && !isEscaped(value, i)) { const l = /^<(https?:\/\/[^<>\s]+)>/i.exec(value.slice(i)); if (l) { add(l[1]); i += l[0].length - 1; continue; } }
    if (value[i] !== "[" || isEscaped(value, i)) continue;
    const close = closingBracket(value, i);
    if (close < 0) break;
    const img = value[i - 1] === "!" && !isEscaped(value, i - 1), label = value.slice(i + 1, close);
    if (value[close + 1] === "(") { const l = destination(value, close + 2); if (l) { if (!img) add(l.url); i = l.end; continue; } }
    else if (value[close + 1] === "[") { const end = closingBracket(value, close + 1); if (end >= 0) { if (!img) add(refs.get(refKey(value.slice(close + 2, end) || label))); i = end; continue; } }
    else if (!img) add(refs.get(refKey(label)));
    i = close;
  }
  return urls;
}

/** A source becomes a citation only when the answer links to that exact fetched URL. */
export function selectCitedSources(markdown: string, sources: readonly WebSource[]): WebSource[] {
  const opts = { allowPrivateNetwork: true }, cited = citedUrls(markdown, opts);
  return sanitizeSearchSources(sources, opts).filter((s) => cited.has(s.url));
}
