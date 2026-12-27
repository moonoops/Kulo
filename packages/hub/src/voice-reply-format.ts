const DEFAULT_MAX_VOICE_REPLY = 1400;
const ELLIPSIS_DIVIDER = "\n…（中间部分已省略，完整内容见聊天）…\n";

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return false;
  return /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed.replace(/\|/g, "").trim().length > 0;
}

function stripMarkdownTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i + 1 < lines.length && isTableRow(lines[i]!) && isTableSeparator(lines[i + 1]!)) {
      i += 2;
      while (i < lines.length && isTableRow(lines[i]!)) i++;
      i--;
      if (out.at(-1) !== "[表格已发送到聊天]") out.push("[表格已发送到聊天]");
      continue;
    }
    out.push(lines[i]!);
  }
  return out.join("\n");
}

function stripFencedCodeBlocks(text: string): string {
  const replaced = text.replace(
    /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n(?:[ \t]*\2[ \t]*(?=\n|$)|[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$))/g,
    "$1[代码已发送到聊天]",
  );
  return replaced.replace(/(?:\[代码已发送到聊天\]\s*){2,}/g, "[代码已发送到聊天]\n");
}

function sliceHeadCodePoints(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  let out = "", units = 0;
  for (const ch of text) {
    if (units + ch.length > maxUnits) break;
    out += ch;
    units += ch.length;
  }
  const minBoundary = Math.floor(out.length * 0.8);
  const boundary = Math.max(
    out.lastIndexOf("\n"),
    out.lastIndexOf("。"),
    out.lastIndexOf("！"),
    out.lastIndexOf("？"),
    out.lastIndexOf(". "),
    out.lastIndexOf("! "),
    out.lastIndexOf("? "),
  );
  if (boundary >= minBoundary) {
    const cut = out[boundary] === "\n" ? boundary : boundary + 1;
    const candidate = out.slice(0, cut).trimEnd();
    if (candidate) return candidate;
  }
  return out.trimEnd();
}

function sliceTailCodePoints(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  const cps = Array.from(text);
  let units = 0, start = cps.length;
  for (let i = cps.length - 1; i >= 0; i--) {
    const len = cps[i]!.length;
    if (units + len > maxUnits) break;
    units += len;
    start = i;
  }
  const raw = cps.slice(start).join("");
  const maxSnap = Math.floor(raw.length * 0.2);
  const matches = [...raw.matchAll(/(?:\n|[。！？.!?]\s+)/g)];
  for (const m of matches) {
    const nextStart = (m.index ?? 0) + m[0].length;
    if (nextStart > 0 && nextStart <= maxSnap) {
      const candidate = raw.slice(nextStart).trimStart();
      if (candidate) return candidate;
    }
  }
  return raw.trimStart();
}

/** Surrogate-safe head+tail truncation that preserves both the opening summary and the closing conclusion. */
export function truncateVoiceHeadTail(text: string, maxChars = DEFAULT_MAX_VOICE_REPLY): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= ELLIPSIS_DIVIDER.length + 16) {
    return sliceHeadCodePoints(text, Math.max(1, maxChars - 1)) + "…";
  }
  const budget = maxChars - ELLIPSIS_DIVIDER.length;
  const headBudget = Math.floor(budget * 0.6);
  const tailBudget = budget - headBudget;
  const head = sliceHeadCodePoints(text, headBudget);
  const tail = sliceTailCodePoints(text, tailBudget);
  if (!head || !tail) return sliceHeadCodePoints(text, Math.max(1, maxChars - 1)) + "…";
  return `${head}${ELLIPSIS_DIVIDER}${tail}`;
}

/** Cleans backend markdown/code/table/link noise into concise spoken-friendly text while preserving conclusions. */
export function formatVoiceReply(raw: string, maxChars = DEFAULT_MAX_VOICE_REPLY, published = true): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  let out = stripFencedCodeBlocks(normalized);
  out = stripMarkdownTables(out);
  // Remove citation/source action links such as [查看原话](...) that cannot be clicked in voice mode.
  out = out.replace(/\[(?:查看原话|查看原文|查看详情|查看来源|原文链接|来源)\]\([^)\n]+\)/gu, "");
  // Convert markdown images ![alt](url) -> alt (if non-empty and not a URL).
  out = out.replace(/!\[([^\]]*)\]\([^)\n]+\)/g, (_m, alt: string) => {
    const clean = alt.trim();
    return clean && !/^(?:https?|file):\/\//i.test(clean) ? clean : "";
  });
  // Convert markdown links [label](url) -> label (drop if label itself is a raw URL).
  out = out.replace(/\[([^\]]+)\]\((?:https?|file|mailto|kulo):\/\/[^)\s]+\)/gi, (_m, label: string) => {
    const clean = label.trim();
    return clean && !/^(?:https?|file):\/\//i.test(clean) ? clean : "";
  });
  // Strip remaining raw URLs and any empty parens left behind.
  out = out.replace(/\(\s*(?:https?|file):\/\/[^\s)]+\s*\)/gi, "");
  out = out.replace(/（\s*(?:https?|file):\/\/[^\s）]+\s*）/gi, "");
  out = out.replace(/\b(?:https?|file):\/\/[^\s<>()[\]"'，。；！？、]+/gi, "");
  out = out.replace(/\(\s*\)|（\s*）/g, "");
  // Strip markdown structural markers (headings, blockquotes, horizontal rules, list bullets, inline code/bold).
  out = out
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1");
  // Normalize whitespace per line without destroying paragraph breaks.
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!out) return published ? "[详细内容已发送到聊天]" : "[没有可口述的内容]";
  const spoken = truncateVoiceHeadTail(out, maxChars);
  return published ? spoken : spoken.replaceAll("已发送到聊天]", "已省略]").replaceAll("，完整内容见聊天", "");
}
