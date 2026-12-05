const TRACKING_QUERY_PARAM_EXACT: ReadonlySet<string> = new Set(
  "fbclid gclid dclid msclkid msockid yclid wickedid mc_cid mc_eid igshid trk _hsenc _hsmi mkt_tok oly_anon_id oly_enc_id vero_id ref_src spm".split(" "),
);

export const isTrackingQueryParam = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_QUERY_PARAM_EXACT.has(lower);
};

/** Strips analytics/referral tracking params (`utm_*`, `fbclid`, `msockid`, etc.) in place. */
export function stripTrackingSearchParams(url: URL): boolean {
  let changed = false;
  for (const key of [...url.searchParams.keys()]) if (isTrackingQueryParam(key)) { url.searchParams.delete(key); changed = true; }
  return changed;
}

export function stripTrackingParamsFromUrl(rawUrl: string): string {
  if (!rawUrl || (!rawUrl.includes("?") && !rawUrl.includes("&"))) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && stripTrackingSearchParams(parsed) ? parsed.toString() : rawUrl;
  } catch { return rawUrl; }
}

const isEscaped = (value: string, index: number): boolean => {
  let n = 0;
  for (let i = index - 1; i >= 0 && value[i] === "\\"; i--) n++;
  return n % 2 === 1;
};

function findClosingBracket(value: string, openIndex: number): number {
  for (let i = openIndex + 1, depth = 1; i < value.length; i++) {
    if (value[i] === "\n" && value[i + 1] === "\n") return -1;
    if (isEscaped(value, i)) continue;
    if (value[i] === "[") depth++; else if (value[i] === "]" && --depth === 0) return i;
  }
  return -1;
}

function parseMarkdownDestination(value: string, start: number): { url: string; angleBracketed: boolean; suffix: string; closeParenIndex: number } | undefined {
  let i = start, url = "", angleBracketed = false;
  const skipWs = () => { while (i < value.length && (value[i] === " " || value[i] === "\t")) i++; };
  skipWs();
  if (value[i] === "<") {
    const closeAngle = value.indexOf(">", i + 1);
    if (closeAngle < 0 || value.slice(i + 1, closeAngle).includes("\n")) return undefined;
    url = value.slice(i + 1, closeAngle); angleBracketed = true; i = closeAngle + 1;
  } else {
    let depth = 0;
    for (; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === "\\" && i + 1 < value.length && /[\\()]/.test(value[i + 1]!)) url += ch + value[++i]!;
      else if (ch === "(") { if (++depth > 16) return undefined; url += ch; }
      else if (ch === ")") { if (depth === 0) break; depth--; url += ch; }
      else if (/\s/.test(ch)) break;
      else url += ch;
    }
    if (depth !== 0) return undefined;
  }
  const suffixStart = i;
  skipWs();
  if (value[i] === '"' || value[i] === "'") {
    const quote = value[i++]!;
    while (i < value.length && (value[i] !== quote || isEscaped(value, i))) if (value[i++] === "\n") return undefined;
    if (value[i++] !== quote) return undefined;
    skipWs();
  }
  return value[i] === ")" ? { url, angleBracketed, suffix: value.slice(suffixStart, i), closeParenIndex: i } : undefined;
}

function cleanBareHttpUrlToken(token: string): string {
  let end = token.length;
  while (end > 0 && /[.,;:!?]/.test(token[end - 1]!)) end--;
  while (end > 0 && token[end - 1] === ")") {
    const c = token.slice(0, end - 1);
    if ((c.match(/\)/g) ?? []).length < (c.match(/\(/g) ?? []).length) break;
    end--;
  }
  return `${stripTrackingParamsFromUrl(token.slice(0, end))}${token.slice(end)}`;
}

function readCitationSpan(text: string, pos: number): { end: number; canonicalUrl: string } | undefined {
  const wrapped = text[pos] === "(" && text[pos + 1] === "[", bracket = wrapped ? pos + 1 : text[pos] === "[" ? pos : -1;
  if (bracket < 0 || (bracket > 0 && text[bracket - 1] === "!" && !isEscaped(text, bracket - 1))) return undefined;
  const close = findClosingBracket(text, bracket);
  const dest = close >= 0 && text[close + 1] === "(" ? parseMarkdownDestination(text, close + 2) : undefined;
  if (!dest) return undefined;
  const end = wrapped ? (text[dest.closeParenIndex + 1] === ")" ? dest.closeParenIndex + 2 : -1) : dest.closeParenIndex + 1;
  const rawDest = dest.url.replace(/\\([\\()])/g, "$1");
  return end >= 0 && /^https?:\/\//i.test(rawDest) ? { end, canonicalUrl: stripTrackingParamsFromUrl(rawDest) } : undefined;
}

function sanitizeProseSegment(prose: string): string {
  if (!/https?:\/\//i.test(prose)) return prose;
  let out = "", folded = "";
  for (let i = 0; i < prose.length;) {
    if (prose[i] === "<" && !isEscaped(prose, i)) {
      const auto = /^<(https?:\/\/[^<>\s]+)>/i.exec(prose.slice(i));
      if (auto) { out += `<${stripTrackingParamsFromUrl(auto[1]!)}>`; i += auto[0].length; continue; }
    }
    if (prose[i] === "[" && !isEscaped(prose, i)) {
      const close = findClosingBracket(prose, i);
      if (close >= 0 && prose[close + 1] === "(") {
        const dest = parseMarkdownDestination(prose, close + 2);
        if (!dest) { if (!prose.slice(close + 2).includes("\n")) { out += prose.slice(i); break; } }
        else {
          const rawLabel = prose.slice(i + 1, close), cleanedUrl = stripTrackingParamsFromUrl(dest.url.replace(/\\([\\()])/g, "$1"));
          const cleanLabel = /^https?:\/\//i.test(rawLabel.trim()) ? stripTrackingParamsFromUrl(rawLabel.trim()) : rawLabel;
          out += `[${cleanLabel}](${dest.angleBracketed ? `<${cleanedUrl}>` : cleanedUrl}${dest.suffix})`;
          i = dest.closeParenIndex + 1; continue;
        }
      }
    }
    const bare = /^https?:\/\/[^\s<>[\]"'`]+/i.exec(prose.slice(i));
    if (bare && (i === 0 || !/[A-Za-z0-9]/.test(prose[i - 1]!))) { out += cleanBareHttpUrlToken(bare[0]); i += bare[0].length; continue; }
    out += prose[i++]!;
  }
  for (let pos = 0; pos < out.length;) {
    const first = readCitationSpan(out, pos);
    if (!first) { folded += out[pos++]!; continue; }
    folded += out.slice(pos, (pos = first.end));
    for (let ws = pos; ; ws = pos) {
      while (ws < out.length && (out[ws] === " " || out[ws] === "\t")) ws++;
      const next = readCitationSpan(out, ws);
      if (!next || next.canonicalUrl !== first.canonicalUrl) break;
      pos = next.end;
    }
  }
  return folded;
}

export function sanitizeMarkdownTrackingLinks(markdown: string): string {
  if (!markdown || !/https?:\/\//i.test(markdown)) return markdown;
  let result = "";
  for (let pos = 0; pos < markdown.length;) {
    if (pos === 0 || markdown[pos - 1] === "\n") {
      const fence = /^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/.exec(markdown.slice(pos));
      if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
        const scan = pos + fence[0].length;
        const closeHit = new RegExp(`^ {0,3}${fence[1]![0]!}{${fence[1]!.length},}[ \\t]*(?:\\n|$)`, "m").exec(markdown.slice(scan));
        const end = closeHit ? scan + closeHit.index + closeHit[0].length : markdown.length;
        result += markdown.slice(pos, end); pos = end; continue;
      }
    }
    const nextTick = markdown.indexOf("`", pos);
    if (nextTick === pos) {
      let tickEnd = pos;
      while (tickEnd < markdown.length && markdown[tickEnd] === "`") tickEnd++;
      const run = markdown.slice(pos, tickEnd);
      let nextPos = tickEnd;
      for (let s = tickEnd, c = 0; (c = markdown.indexOf(run, s)) >= 0; s = c + 1) {
        if (markdown[c - 1] !== "`" && markdown[c + run.length] !== "`") { nextPos = c + run.length; break; }
      }
      result += markdown.slice(pos, nextPos); pos = nextPos; continue;
    }
    const nextNl = markdown.indexOf("\n", pos);
    const boundary = Math.min(markdown.length, nextTick >= 0 ? nextTick : markdown.length, nextNl >= 0 ? nextNl + 1 : markdown.length);
    result += sanitizeProseSegment(markdown.slice(pos, boundary));
    pos = boundary;
  }
  return result;
}
