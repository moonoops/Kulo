const TRACKING_QUERY_PARAM_EXACT: ReadonlySet<string> = new Set(
  "fbclid gclid dclid msclkid msockid yclid wickedid mc_cid mc_eid igshid trk _hsenc _hsmi mkt_tok oly_anon_id oly_enc_id vero_id ref_src spm".split(" "),
);
const HTTP_RE = /^https?:\/\//i;
const TITLE_CLOSE_RE = /^([\t ]*(?:(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')[\t ]*)?)\)/;
const isEscaped = (s: string, i: number) => ((s.slice(0, i).match(/\\+$/)?.[0].length ?? 0) & 1) === 1;
const skipWs = (s: string, i: number) => i + (s.slice(i).match(/^[ \t]*/)?.[0].length ?? 0);

export const isTrackingQueryParam = (name: string): boolean =>
  name.toLowerCase().startsWith("utm_") || TRACKING_QUERY_PARAM_EXACT.has(name.toLowerCase());

/** Strips analytics/referral tracking params (`utm_*`, `fbclid`, `msockid`, etc.) in place. */
export function stripTrackingSearchParams(url: URL): boolean {
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    if (!isTrackingQueryParam(key)) continue;
    url.searchParams.delete(key);
    changed = true;
  }
  return changed;
}

export function stripTrackingParamsFromUrl(rawUrl: string): string {
  if (!rawUrl || (!rawUrl.includes("?") && !rawUrl.includes("&"))) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && stripTrackingSearchParams(parsed) ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

function findClosingBracket(value: string, openIndex: number): number {
  for (let i = openIndex + 1, depth = 1; i < value.length; i++) {
    if (value[i] === "\n" && value[i + 1] === "\n") return -1;
    if (isEscaped(value, i)) continue;
    if (value[i] === "[") depth++;
    else if (value[i] === "]" && --depth === 0) return i;
  }
  return -1;
}
function parseMarkdownDestination(value: string, start: number) {
  let i = skipWs(value, start);
  let url = "";
  const angle = value[i] === "<" ? /^<([^>\n]*)>/.exec(value.slice(i)) : null;
  if (angle) {
    url = angle[1]!;
    i += angle[0].length;
  } else if (value[i] === "<") return undefined;
  else {
    let depth = 0;
    for (; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === "\\" && i + 1 < value.length && /[\\()]/.test(value[i + 1]!)) url += ch + value[++i]!;
      else if (ch === ")" && depth === 0) break;
      else if (ch === "(" || ch === ")") {
        depth += ch === "(" ? 1 : -1;
        if (depth > 16) return undefined;
        url += ch;
      } else if (/\s/.test(ch)) break;
      else url += ch;
    }
    if (depth !== 0) return undefined;
  }
  const tail = TITLE_CLOSE_RE.exec(value.slice(i));
  return tail ? { url, angleBracketed: Boolean(angle), suffix: tail[1]!, closeParenIndex: i + tail[0].length - 1 } : undefined;
}
function parseMdLink(text: string, bracket: number) {
  const close = findClosingBracket(text, bracket);
  if (close < 0 || text[close + 1] !== "(") return undefined;
  const dest = parseMarkdownDestination(text, close + 2);
  if (!dest) return { close, dest: undefined };
  const rawUrl = dest.url.replace(/\\([\\()])/g, "$1");
  return { close, dest, rawUrl, cleanedUrl: stripTrackingParamsFromUrl(rawUrl) };
}
function cleanBareHttpUrlToken(token: string): string {
  let end = token.replace(/[.,;:!?]+$/, "").length;
  while (end > 0 && token[end - 1] === ")") {
    const c = token.slice(0, end - 1);
    if ((c.match(/\)/g) ?? []).length < (c.match(/\(/g) ?? []).length) break;
    end--;
  }
  return `${stripTrackingParamsFromUrl(token.slice(0, end))}${token.slice(end)}`;
}
function readCitationSpan(text: string, pos: number): { end: number; canonicalUrl: string } | undefined {
  const wrapped = text[pos] === "(" && text[pos + 1] === "[";
  const bracket = wrapped ? pos + 1 : text[pos] === "[" ? pos : -1;
  if (bracket < 0 || (bracket > 0 && text[bracket - 1] === "!" && !isEscaped(text, bracket - 1))) return undefined;
  const link = parseMdLink(text, bracket);
  if (!link?.dest || !HTTP_RE.test(link.rawUrl)) return undefined;
  const end = wrapped ? (text[link.dest.closeParenIndex + 1] === ")" ? link.dest.closeParenIndex + 2 : -1) : link.dest.closeParenIndex + 1;
  return end >= 0 ? { end, canonicalUrl: link.cleanedUrl } : undefined;
}
function sanitizeProseSegment(prose: string): string {
  if (!/https?:\/\//i.test(prose)) return prose;
  let out = "";
  for (let i = 0; i < prose.length;) {
    const tail = prose.slice(i);
    const auto = prose[i] === "<" && !isEscaped(prose, i) ? /^<(https?:\/\/[^<>\s]+)>/i.exec(tail) : null;
    if (auto) {
      out += `<${stripTrackingParamsFromUrl(auto[1]!)}>`;
      i += auto[0].length;
    } else if (prose[i] === "[" && !isEscaped(prose, i)) {
      const link = parseMdLink(prose, i);
      if (link && !link.dest && !prose.slice(link.close + 2).includes("\n")) {
        out += tail;
        break;
      }
      if (link?.dest) {
        const rawLabel = prose.slice(i + 1, link.close);
        const cleanLabel = HTTP_RE.test(rawLabel.trim()) ? stripTrackingParamsFromUrl(rawLabel.trim()) : rawLabel;
        out += `[${cleanLabel}](${link.dest.angleBracketed ? `<${link.cleanedUrl}>` : link.cleanedUrl}${link.dest.suffix})`;
        i = link.dest.closeParenIndex + 1;
      } else out += prose[i++]!;
    } else {
      const bare = (i === 0 || !/[A-Za-z0-9]/.test(prose[i - 1]!)) ? /^https?:\/\/[^\s<>[\]"'`]+/i.exec(tail) : null;
      if (bare) {
        out += cleanBareHttpUrlToken(bare[0]);
        i += bare[0].length;
      } else out += prose[i++]!;
    }
  }
  let folded = "";
  for (let pos = 0; pos < out.length;) {
    const first = readCitationSpan(out, pos);
    if (first) {
      folded += out.slice(pos, (pos = first.end));
      for (let n = readCitationSpan(out, skipWs(out, pos)); n?.canonicalUrl === first.canonicalUrl; n = readCitationSpan(out, skipWs(out, pos))) pos = n.end;
    } else folded += out[pos++]!;
  }
  return folded;
}

export function sanitizeMarkdownTrackingLinks(markdown: string): string {
  if (!markdown || !/https?:\/\//i.test(markdown)) return markdown;
  let result = "";
  for (let pos = 0; pos < markdown.length;) {
    const fence = pos === 0 || markdown[pos - 1] === "\n" ? /^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/.exec(markdown.slice(pos)) : null;
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      const scan = pos + fence[0].length;
      const closeHit = new RegExp(`^ {0,3}${fence[1]![0]!}{${fence[1]!.length},}[ \\t]*(?:\\n|$)`, "m").exec(markdown.slice(scan));
      const end = closeHit ? scan + closeHit.index + closeHit[0].length : markdown.length;
      result += markdown.slice(pos, (pos = end));
    } else if (markdown[pos] === "`") {
      const run = /^`+/.exec(markdown.slice(pos))![0];
      const closeHit = new RegExp(`(?<!\`)${run}(?!\`)`).exec(markdown.slice(pos + run.length));
      const end = closeHit ? pos + run.length + closeHit.index + run.length : pos + run.length;
      result += markdown.slice(pos, (pos = end));
    } else {
      const nextTick = markdown.indexOf("`", pos);
      const nextNl = markdown.indexOf("\n", pos);
      const boundary = Math.min(markdown.length, nextTick >= 0 ? nextTick : markdown.length, nextNl >= 0 ? nextNl + 1 : markdown.length);
      result += sanitizeProseSegment(markdown.slice(pos, (pos = boundary)));
    }
  }
  return result;
}
