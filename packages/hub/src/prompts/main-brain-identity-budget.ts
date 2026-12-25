import {
  redactSensitiveText,
  type ExternalAgentKind, type IdentityFile, type MainBrainPosture,
} from "@kulo/protocol";
import {
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, isUneditedIdentityPlaceholder,
} from "./identity-templates.js";

export const INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS = "<kulo_instructions>\n\n</kulo_instructions>".length;
export const INLINE_SESSION_CONTEXT_WRAPPER_CHARS = "<kulo_session_context>\n\n</kulo_session_context>".length;
export const INLINE_CONTEXT_DELTA_WRAPPER_CHARS = "<kulo_context_delta>\n\n</kulo_context_delta>".length;

const MAX_IDENTITY_DOC_CHARS = 8_000;
const MAX_PROACTIVE_PREFS_PROMPT_CHARS = 320;
const PROACTIVE_PREF_TEMPLATE_LINES = new Set<string>(
  [KULO_IDENTITY_TEMPLATES["proactive-preferences.md"], KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"]]
    .flatMap((tpl) => tpl.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)),
);

const HIGH_PRIORITY_SAFETY_CLAUSE_RE =
  /绝不越权|未授权外部变更|未授权|未经确认|外发或高危|高危操作|正式承诺须有收据|真实工具凭据|真实工具收据|不装懂|unauthorized\s+external|without\s+explicit\s+confirmation|never\s+fabricate|never\s+execute\s+unauthorized|never\s+bluff|confirm\s+destructive|outbound\s+actions|promises\s+with\s+receipts|verify\s+tool\s+receipts/i;

const SECONDARY_CORE_CLAUSE_RE =
  /第一人称|始终以[“"']?我|核实|核验|收据|凭据|高危|外发|确认|Speak\s+naturally\s+as\s+"I"|Speak\s+directly\s+in\s+first\s+person|first[- ]person|verified\s+results|verify|receipt|destructive|outbound|confirm/i;

export interface IdentityContextSlice {
  language?: string;
  userName?: string;
  identityDocuments?: ReadonlyArray<{ file: IdentityFile | string; text: string }>;
  redact?: (text: string) => string;
}

export interface IdentityPromptSnapshot {
  userName: string;
  docs: Map<string, string>;
}

export function usesOutOfBandStaticSoulChannel(
  kind?: ExternalAgentKind,
  posture: MainBrainPosture = "isolated_brain",
): boolean {
  return kind === "hermes" && posture === "isolated_brain";
}

export const clipEllipsis = (text: string, maxChars: number): string => {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  return maxChars === 1 ? "…" : `${clean.slice(0, maxChars - 1).trimEnd()}…`;
};

const truncateIdentityText = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}\n…(truncated)`;
};

export function clipAtClauseBoundary(text: string, maxChars: number): string {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 2) return clipEllipsis(clean, maxChars);
  const window = clean.slice(0, maxChars - 1);
  let best = -1;
  for (const sep of ["\n", "。", "；", ". ", "; ", "！", "!", "，", ", "]) {
    const idx = window.lastIndexOf(sep);
    const end = idx >= 0 ? idx + sep.trimEnd().length : -1;
    if (end >= Math.floor((maxChars - 1) * 0.55) && end > best) best = end;
  }
  return best > 0 ? `${clean.slice(0, best).trimEnd()}…` : clipEllipsis(clean, maxChars);
}

function diffSpanBounds(oldStr: string, nextStr: string): { p: number; endOld: number; endNext: number } {
  let p = 0;
  const minLen = Math.min(oldStr.length, nextStr.length);
  while (p < minLen && oldStr.charCodeAt(p) === nextStr.charCodeAt(p)) p++;
  let s = 0;
  while (s < oldStr.length - p && s < nextStr.length - p
      && oldStr.charCodeAt(oldStr.length - 1 - s) === nextStr.charCodeAt(nextStr.length - 1 - s)) {
    s++;
  }
  return { p, endOld: oldStr.length - s, endNext: nextStr.length - s };
}

export function prioritizeIdentityAgreementBody(body: string, maxChars: number, priorBody?: string): string {
  const clean = body.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  const diff = priorBody !== undefined && priorBody.trim() !== clean ? diffSpanBounds(priorBody.trim(), clean) : undefined;
  const lines = clean.split("\n").map((l) => l.trimEnd()).filter((l) => Boolean(l.trim()));
  const heading = lines[0]?.startsWith("#") ? lines[0].trim() : undefined;
  const contentLines = heading ? lines.slice(1) : lines;

  interface ClauseItem { idx: number; raw: string; compact: string; tier: 0 | 1 | 2 }
  const items: ClauseItem[] = [];
  const seen = new Set<string>();
  let seq = 0;
  const stripBullet = (s: string) => s.replace(/^[-*•]\s*(?:\*\*[^*\n]{1,56}\*\*\s*[:：]\s*)?/, "").trim() || s;
  const emitPiece = (rawPiece: string, absStart: number, absEnd: number) => {
    const raw = rawPiece.trim();
    if (!raw || seen.has(raw)) return;
    seen.add(raw);
    const compact = stripBullet(raw);
    const overlapsDiff = Boolean(diff && absEnd > diff.p && absStart < Math.max(diff.p + 1, diff.endNext));
    const tier: 0 | 1 | 2 = overlapsDiff || HIGH_PRIORITY_SAFETY_CLAUSE_RE.test(raw)
      ? 0
      : SECONDARY_CORE_CLAUSE_RE.test(raw) ? 1 : 2;
    items.push({ idx: seq++, raw, compact, tier });
  };
  const pushChunk = (rawChunk: string, absStart: number, absEnd: number) => {
    const trimmed = rawChunk.trim();
    if (!trimmed) return;
    if (stripBullet(trimmed).length <= maxChars) {
      emitPiece(trimmed, absStart, absEnd);
      return;
    }
    for (const clause of rawChunk.matchAll(/[^，,、—]+[，,、—]?/gu)) {
      const cRaw = clause[0];
      const cBase = absStart + (clause.index ?? 0);
      let subPos = 0;
      while (subPos < cRaw.length) {
        while (subPos < cRaw.length && /\s/.test(cRaw[subPos]!)) subPos++;
        if (subPos >= cRaw.length) break;
        const remTrimmed = cRaw.slice(subPos).trimEnd();
        if (!remTrimmed) break;
        if (stripBullet(remTrimmed).length <= maxChars) {
          emitPiece(remTrimmed, cBase + subPos, cBase + subPos + remTrimmed.length);
          break;
        }
        let cut = Math.min(maxChars, remTrimmed.length - 1);
        const sm = HIGH_PRIORITY_SAFETY_CLAUSE_RE.exec(remTrimmed);
        if (sm && sm.index > 0 && sm.index < cut && sm.index + sm[0].length > cut) {
          cut = sm.index;
        } else if (diff) {
          const relDiff = diff.p - (cBase + subPos);
          if (relDiff > 0 && relDiff < cut && diff.endNext > cBase + subPos + cut) cut = relDiff;
        }
        if (cut === Math.min(maxChars, remTrimmed.length - 1)) {
          const minBreak = Math.max(1, Math.floor(cut * 0.6));
          for (let k = cut - 1; k >= minBreak; k--) {
            if (/\s/.test(remTrimmed[k]!)) { cut = k + 1; break; }
          }
        }
        cut = Math.max(1, Math.min(cut, maxChars, remTrimmed.length - 1));
        emitPiece(remTrimmed.slice(0, cut), cBase + subPos, cBase + subPos + cut);
        subPos += cut;
      }
    }
  };

  let searchFrom = heading ? clean.indexOf(heading) + heading.length : 0;
  for (const line of contentLines) {
    const linePos = clean.indexOf(line, searchFrom);
    const basePos = linePos >= 0 ? linePos : searchFrom;
    if (linePos >= 0) searchFrom = linePos + line.length;
    for (const m of line.matchAll(/[^。！？.!?;；\n]+[。！？.!?;；]?/gu)) {
      const start = basePos + (m.index ?? 0);
      pushChunk(m[0], start, start + m[0].length);
    }
  }

  const pack = (useCompact: boolean) => {
    const ordered = [...items].sort((a, b) => a.tier - b.tier || a.idx - b.idx);
    const picked: Array<{ idx: number; tier: 0 | 1 | 2; text: string }> = [];
    let used = 0, t0 = 0, t1 = 0;
    for (const it of ordered) {
      const text = useCompact ? it.compact : it.raw;
      const sep = picked.length > 0 ? 1 : 0;
      if (used + sep + text.length <= maxChars) {
        picked.push({ idx: it.idx, tier: it.tier, text });
        used += sep + text.length;
        if (it.tier === 0) t0++; else if (it.tier === 1) t1++;
      }
    }
    return { picked, t0, t1 };
  };

  const rawPack = pack(false);
  const compactPack = pack(true);
  const chosen = compactPack.t0 > rawPack.t0
    || (compactPack.t0 === rawPack.t0 && compactPack.t1 > rawPack.t1)
    || (compactPack.t0 === rawPack.t0 && compactPack.t1 === rawPack.t1 && compactPack.picked.length > rawPack.picked.length)
    ? compactPack : rawPack;
  if (chosen.picked.length > 0) {
    const sorted = [...chosen.picked].sort((a, b) => a.idx - b.idx);
    const joiner = sorted.some((x) => /^[-*•]/.test(x.text)) ? "\n" : " ";
    const joined = sorted.map((x) => x.text).join(joiner).trim();
    if (heading && heading.length + 1 + joined.length <= maxChars) return `${heading}\n${joined}`;
    return joined;
  }

  const safetyMatch = HIGH_PRIORITY_SAFETY_CLAUSE_RE.exec(clean);
  if (safetyMatch && maxChars >= 4) {
    const mEnd = safetyMatch.index + safetyMatch[0].length;
    const winEnd = Math.min(clean.length, Math.max(mEnd, safetyMatch.index + maxChars - 2));
    const winStart = Math.max(0, winEnd - (maxChars - (winEnd < clean.length ? 2 : 1)));
    return `${winStart > 0 ? "…" : ""}${clean.slice(winStart, winEnd).trim()}${winEnd < clean.length ? "…" : ""}`;
  }
  return clipAtClauseBoundary(clean, maxChars);
}

export function formatIdentityDocumentBody(file: IdentityFile | string, rawText: string, redact: (v: string) => string): string {
  if (file !== "proactive-preferences.md") return truncateIdentityText(redact(rawText), MAX_IDENTITY_DOC_CHARS);
  const stripped = rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => {
      const t = l.trim();
      return Boolean(t) && !PROACTIVE_PREF_TEMPLATE_LINES.has(t);
    })
    .join("\n")
    .trim();
  return clipEllipsis(redact(stripped || rawText.trim()), MAX_PROACTIVE_PREFS_PROMPT_CHARS);
}

export function captureMainBrainIdentitySnapshot(
  ctx: Pick<IdentityContextSlice, "userName" | "identityDocuments" | "redact">,
): IdentityPromptSnapshot {
  const redact = (value: string) => redactSensitiveText(ctx.redact?.(value) ?? value);
  const cleanUserName = ctx.userName?.replace(/[\r\n\0]+/g, " ").trim() ?? "";
  const userName = cleanUserName ? clipEllipsis(redact(cleanUserName), 80) : "";
  const docs = new Map<string, string>();
  for (const d of ctx.identityDocuments ?? []) {
    if (isUneditedIdentityPlaceholder(d.file, d.text)) continue;
    const body = formatIdentityDocumentBody(d.file, d.text, redact);
    if (body) docs.set(d.file, body);
  }
  return { userName, docs };
}

export function extractChangedDocWindow(
  file: string,
  prevBody: string | undefined,
  nextBody: string,
  maxChars: number,
): { excerpt: string; complete: boolean } {
  if (maxChars <= 0) return { excerpt: "", complete: false };
  if (nextBody.length <= maxChars) return { excerpt: nextBody, complete: true };
  if (prevBody === undefined && file === "identity-agreement.md") {
    const prio = prioritizeIdentityAgreementBody(nextBody, maxChars);
    return { excerpt: prio, complete: prio === nextBody };
  }
  const { p, endNext: endChange } = diffSpanBounds(prevBody ?? "", nextBody);
  const spanLen = endChange - p;
  const stripped = nextBody.replace(/^#[^\n]+\n+/, "").trim() || nextBody;
  if (stripped.length <= maxChars && p >= nextBody.length - stripped.length) return { excerpt: stripped, complete: true };
  if (maxChars < 4) return { excerpt: "", complete: false };
  if (endChange === nextBody.length && spanLen <= maxChars - 1) {
    const winStart = Math.max(0, nextBody.length - (maxChars - 1));
    return { excerpt: winStart > 0 ? `…${nextBody.slice(winStart)}` : nextBody, complete: true };
  }
  const anchorEnd = Math.max(p + 1, endChange), needTrail = anchorEnd < nextBody.length ? 1 : 0, needLead = p > 0 ? 1 : 0;
  const innerCap = maxChars - needLead - needTrail;
  if (innerCap >= 1 && spanLen <= innerCap) {
    const extra = innerCap - spanLen, lineStart = nextBody.lastIndexOf("\n", Math.max(0, p - 1)) + 1;
    const preCtx = Math.min(extra, Math.max(Math.min(extra, p - lineStart), Math.floor(extra * 0.6)));
    let winStart = Math.max(0, p - preCtx), winEnd = Math.min(nextBody.length, winStart + innerCap);
    if (winEnd < endChange) { winEnd = endChange; winStart = Math.max(0, winEnd - innerCap); }
    return { excerpt: `${winStart > 0 ? "…" : ""}${nextBody.slice(winStart, winEnd).trim()}${winEnd < nextBody.length ? "…" : ""}`, complete: true };
  }
  const tailCap = Math.max(1, maxChars - (p > 0 ? 1 : 0) - (endChange < nextBody.length ? 1 : 0));
  const sliceStart = Math.max(0, endChange - tailCap);
  return { excerpt: `${sliceStart > 0 ? "…" : ""}${nextBody.slice(sliceStart, sliceStart + tailCap).trim()}${sliceStart + tailCap < nextBody.length ? "…" : ""}`, complete: false };
}

export function formatDynamicPersonalSections(
  docs: ReadonlyArray<{ file: IdentityFile | string; text: string }>,
  redact: (v: string) => string,
  maxTotalChars: number,
  priorSnap?: IdentityPromptSnapshot,
): string[] {
  const items = docs
    .map((d) => ({ file: d.file, header: `## ${d.file}\n`, body: formatIdentityDocumentBody(d.file, d.text, redact) }))
    .filter((it) => Boolean(it.body));
  if (!items.length || maxTotalChars <= 0) return [];
  const fullLen = items.reduce((s, it) => s + it.header.length + it.body.length, 0) + (items.length - 1) * 2;
  if (fullLen <= maxTotalChars) return items.map((it) => `${it.header}${it.body}`);

  const renderBody = (it: (typeof items)[number], cap: number) => {
    if (it.body.length <= cap) return it.body;
    const prevBody = priorSnap?.docs.get(it.file);
    if (priorSnap && prevBody !== it.body) {
      return extractChangedDocWindow(it.file, prevBody, it.body, cap).excerpt || clipEllipsis(it.body, cap);
    }
    return clipEllipsis(it.body, cap);
  };

  const overhead = items.reduce((s, it) => s + it.header.length, 0) + (items.length - 1) * 2;
  if (maxTotalChars <= overhead + items.length) {
    const out: string[] = [];
    let rem = maxTotalChars;
    const ordered = [...items].sort((a, b) => (a.file === "proactive-preferences.md" ? -1 : b.file === "proactive-preferences.md" ? 1 : 0));
    for (const it of ordered) {
      const sep = out.length ? 2 : 0, avail = rem - sep - it.header.length;
      if (avail < 1) continue;
      const body = renderBody(it, avail);
      out.push(`${it.header}${body}`);
      rem -= sep + it.header.length + body.length;
    }
    return out;
  }

  const availBody = maxTotalChars - overhead;
  if (items.length === 1) return [`${items[0]!.header}${renderBody(items[0]!, availBody)}`];

  const caps = new Map<string, number>();
  const changed = priorSnap ? items.filter((it) => priorSnap.docs.get(it.file) !== it.body) : [];
  const unchanged = priorSnap ? items.filter((it) => priorSnap.docs.get(it.file) === it.body) : [];
  if (changed.length > 0 && unchanged.length > 0) {
    let rem = availBody;
    for (const u of unchanged) {
      const uCap = Math.min(u.body.length, Math.max(14, Math.min(28, Math.floor(availBody * 0.3))));
      const safeCap = Math.max(1, Math.min(uCap, rem - changed.length));
      caps.set(u.file, safeCap);
      rem -= safeCap;
    }
    const each = Math.max(1, Math.floor(rem / changed.length));
    changed.forEach((c, idx) => caps.set(c.file, idx === changed.length - 1 ? Math.max(1, rem - each * (changed.length - 1)) : each));
  } else {
    const prefs = items.find((it) => it.file === "proactive-preferences.md");
    const others = items.filter((it) => it !== prefs);
    if (prefs && others.length === 1) {
      const other = others[0]!;
      let prefsCap = Math.min(prefs.body.length, Math.max(Math.min(120, Math.floor(availBody / 2)), Math.floor(availBody * 0.4)));
      let otherCap = Math.min(other.body.length, Math.max(1, availBody - prefsCap));
      if (otherCap < availBody - prefsCap) prefsCap = Math.min(prefs.body.length, availBody - otherCap);
      if (prefsCap < availBody - otherCap) otherCap = Math.min(other.body.length, availBody - prefsCap);
      caps.set(prefs.file, prefsCap);
      caps.set(other.file, otherCap);
    } else {
      const each = Math.max(1, Math.floor(availBody / items.length));
      items.forEach((it, idx) => caps.set(it.file, idx === items.length - 1 ? availBody - each * (items.length - 1) : each));
    }
  }
  return items.map((it) => `${it.header}${renderBody(it, caps.get(it.file) ?? 1)}`);
}

export function buildMainBrainIdentityDelta(
  ctx: IdentityContextSlice,
  opts?: { emitClearedWhenEmpty?: boolean; maxChars?: number; priorSnap?: IdentityPromptSnapshot },
): string {
  const isEn = ctx.language?.trim().toLowerCase().startsWith("en") ?? false;
  const redact = (value: string) => redactSensitiveText(ctx.redact?.(value) ?? value);
  const cleanUserName = ctx.userName?.replace(/[\r\n\0]+/g, " ").trim() ?? "";
  const redactedName = cleanUserName ? clipEllipsis(redact(cleanUserName), 80) : "";
  const docs = (ctx.identityDocuments ?? []).filter((d) => !isUneditedIdentityPlaceholder(d.file, d.text));
  const heading = isEn ? "# Identity & Relationship Agreements" : "# 身份与关系约定";
  const userNameBlock = redactedName
    ? (isEn
      ? `- User preferred name: ${redactedName} (use naturally when appropriate; do not repeat every turn).`
      : `- 用户约定称呼：${redactedName}（日常自然使用即可，不必每条重复）。`)
    : "";
  const compactUserNameBlock = redactedName
    ? (isEn ? `- User preferred name: ${redactedName}.` : `- 用户约定称呼：${redactedName}。`)
    : "";
  const docItems = docs
    .map((d) => ({ file: d.file, header: `## ${d.file}\n`, body: formatIdentityDocumentBody(d.file, d.text, redact) }))
    .filter((it) => Boolean(it.body));
  const blocks: string[] = [...(userNameBlock ? [userNameBlock] : []), ...docItems.map((it) => `${it.header}${it.body}`)];
  if (!blocks.length) return opts?.emitClearedWhenEmpty ? `${heading}\n${isEn ? "(cleared)" : "（已清空）"}` : "";
  const full = `${heading}\n${blocks.join("\n\n")}`;
  if (opts?.maxChars === undefined || full.length <= opts.maxChars) return full;
  const cap = opts.maxChars;
  if (cap <= 0) return "";
  if (cap <= heading.length + 2) return clipEllipsis(full, cap);
  const outBlocks: string[] = [];
  let rem = cap - heading.length - 1;
  if (compactUserNameBlock) {
    const chosenUser = rem >= compactUserNameBlock.length + (docItems.length ? docItems[0]!.header.length + 6 : 0)
      ? compactUserNameBlock
      : clipEllipsis(compactUserNameBlock, Math.max(1, rem - (docItems.length ? docItems[0]!.header.length + 4 : 0)));
    if (chosenUser) { outBlocks.push(chosenUser); rem -= chosenUser.length; }
  }
  const renderDoc = (it: (typeof docItems)[number], avail: number) =>
    it.file === "identity-agreement.md"
      ? prioritizeIdentityAgreementBody(it.body, avail, opts?.priorSnap?.docs.get("identity-agreement.md"))
      : (opts?.priorSnap && opts.priorSnap.docs.get(it.file) !== it.body
          ? (extractChangedDocWindow(it.file, opts.priorSnap.docs.get(it.file), it.body, avail).excerpt || clipEllipsis(it.body, avail))
          : clipEllipsis(it.body, avail));

  if (docItems.length && rem > 0) {
    const docRem = rem - (outBlocks.length ? 2 : 0);
    const headersOverhead = docItems.reduce((s, it) => s + it.header.length, 0) + (docItems.length - 1) * 2;
    if (docRem > headersOverhead + docItems.length) {
      let availBody = docRem - headersOverhead;
      const alloc = new Array<number>(docItems.length).fill(0);
      const pendingIdx = docItems.map((_, idx) => idx);
      while (pendingIdx.length && availBody > 0) {
        const share = Math.max(1, Math.floor(availBody / pendingIdx.length));
        let settledShort = false;
        for (let k = pendingIdx.length - 1; k >= 0; k--) {
          const idx = pendingIdx[k]!;
          if (docItems[idx]!.body.length <= share) {
            alloc[idx] = docItems[idx]!.body.length;
            availBody -= alloc[idx]!;
            pendingIdx.splice(k, 1);
            settledShort = true;
          }
        }
        if (!settledShort) {
          pendingIdx.forEach((idx, k) => { alloc[idx] = k === pendingIdx.length - 1 ? availBody - share * (pendingIdx.length - 1) : share; });
          break;
        }
      }
      for (let i = 0; i < docItems.length; i++) outBlocks.push(`${docItems[i]!.header}${renderDoc(docItems[i]!, Math.max(1, alloc[i]!))}`);
    } else {
      let left = docRem;
      for (let i = 0; i < docItems.length; i++) {
        const itemSep = i > 0 ? 2 : 0, avail = left - itemSep - docItems[i]!.header.length;
        if (avail < 1) break;
        const body = renderDoc(docItems[i]!, avail);
        outBlocks.push(`${docItems[i]!.header}${body}`);
        left -= itemSep + docItems[i]!.header.length + body.length;
      }
    }
  }
  const capped = outBlocks.length ? `${heading}\n${outBlocks.join("\n\n")}` : clipEllipsis(full, cap);
  return capped.length <= cap ? capped : clipEllipsis(capped, cap);
}

export function buildMainBrainSurgicalIdentityDelta(
  ctx: IdentityContextSlice,
  priorSnap: IdentityPromptSnapshot | undefined,
  maxChars: number,
): { text: string; complete: boolean } {
  if (!priorSnap) {
    const full = buildMainBrainIdentityDelta(ctx, { emitClearedWhenEmpty: true });
    return full.length <= maxChars ? { text: full, complete: true } : { text: buildMainBrainIdentityDelta(ctx, { emitClearedWhenEmpty: true, maxChars }), complete: false };
  }
  const isEn = ctx.language?.trim().toLowerCase().startsWith("en") ?? false;
  const heading = isEn ? "# Identity & Relationship Agreements" : "# 身份与关系约定";
  const cur = captureMainBrainIdentitySnapshot(ctx);
  if (!cur.userName && cur.docs.size === 0) {
    const cleared = `${heading}\n${isEn ? "(cleared)" : "（已清空）"}`;
    return { text: cleared.length <= maxChars ? cleared : clipEllipsis(cleared, maxChars), complete: cleared.length <= maxChars };
  }
  if (maxChars <= heading.length + 4) return { text: "", complete: false };
  const blocks: string[] = [];
  let rem = maxChars - heading.length - 1, complete = true;
  if (cur.userName !== priorSnap.userName) {
    const nameLine = cur.userName
      ? (isEn ? `- User preferred name: ${cur.userName}.` : `- 用户约定称呼：${cur.userName}。`)
      : (isEn ? "- User preferred name: (cleared)." : "- 用户约定称呼：（已清空）。");
    if (nameLine.length <= rem) { blocks.push(nameLine); rem -= nameLine.length; } else complete = false;
  }
  const removed = [...priorSnap.docs.keys()].filter((k) => !cur.docs.has(k));
  if (removed.length) {
    const sep = blocks.length ? 2 : 0, rmLine = isEn ? `- Cleared: ${removed.join(", ")}` : `- 已清空：${removed.join("、")}`;
    if (sep + rmLine.length <= rem) { blocks.push(rmLine); rem -= sep + rmLine.length; } else complete = false;
  }
  const changedDocs = [...cur.docs.entries()].filter(([file, body]) => priorSnap.docs.get(file) !== body)
    .map(([file, body]) => ({ file, header: `## ${file}\n`, prevBody: priorSnap.docs.get(file), nextBody: body }));
  if (changedDocs.length) {
    const docRem = rem - (blocks.length ? 2 : 0);
    const headersCost = changedDocs.reduce((s, d) => s + d.header.length, 0) + (changedDocs.length - 1) * 2;
    if (docRem < headersCost + changedDocs.length * 4) {
      complete = false;
      let left = docRem;
      for (const d of changedDocs) {
        const avail = left - (blocks.length ? 2 : 0) - d.header.length;
        if (avail < 4) break;
        const { excerpt, complete: docOk } = extractChangedDocWindow(d.file, d.prevBody, d.nextBody, avail);
        if (!docOk) complete = false;
        if (excerpt) { blocks.push(`${d.header}${excerpt}`); left -= (blocks.length > 1 ? 2 : 0) + d.header.length + excerpt.length; }
      }
    } else {
      const availBody = docRem - headersCost, each = Math.floor(availBody / changedDocs.length);
      changedDocs.forEach((d, idx) => {
        const cap = idx === changedDocs.length - 1 ? availBody - each * (changedDocs.length - 1) : each;
        const { excerpt, complete: docOk } = extractChangedDocWindow(d.file, d.prevBody, d.nextBody, cap);
        if (!docOk || !excerpt) complete = false;
        if (excerpt) blocks.push(`${d.header}${excerpt}`);
      });
    }
  }
  if (!blocks.length) return { text: "", complete: false };
  const assembled = `${heading}\n${blocks.join("\n\n")}`;
  return { text: assembled, complete: complete && assembled.length <= maxChars };
}

const OUTER_PROMPT_SECTION_PREFIXES = [
  "# Dynamic Runtime Context (",
  "# 动态运行上下文（",
  "# Safety & Privacy Redlines\n",
  "# 安全与隐私红线\n",
  "# Multi-Device Dispatch Ownership (3+1)\n",
  "# 多设备派单归属原则（3+1）\n",
  "# Identity & Relationship Agreements\n",
  "# 身份与关系约定\n",
  "# Session Context",
  "# 会话环境索引",
  "# Living Summary",
  "# Topic Binding Updated\n",
  "# 话题绑定已更新\n",
] as const;

function findNextOuterSectionBoundary(tail: string, knownDocFiles: ReadonlySet<string>): number {
  let earliest = -1;
  const noteHit = (idx: number) => { if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx; };
  for (const hdr of OUTER_PROMPT_SECTION_PREFIXES) {
    noteHit(tail.indexOf(`\n\n${hdr}`));
  }
  for (const docFile of knownDocFiles) {
    noteHit(tail.indexOf(`\n\n## ${docFile}\n`));
  }
  return earliest;
}

function extractDocSectionsFromPayload(
  payload: string,
  file: string,
  knownDocFiles: ReadonlySet<string>,
  renderedExcerpts?: ReadonlyMap<string, string>,
): string[] {
  const exact = renderedExcerpts?.get(file);
  if (exact !== undefined && payload.includes(`## ${file}\n${exact}`)) {
    return [exact.trim()];
  }
  const marker = `## ${file}\n`;
  const out: string[] = [];
  let from = 0;
  while (from < payload.length) {
    const idx = payload.indexOf(marker, from);
    if (idx < 0) break;
    const start = idx + marker.length;
    const tail = payload.slice(start);
    const nextSec = findNextOuterSectionBoundary(tail, knownDocFiles);
    out.push((nextSec >= 0 ? tail.slice(0, nextSec) : tail).trim());
    from = start + (nextSec >= 0 ? nextSec : tail.length);
  }
  return out;
}

export function collectRenderedIdentityExcerpts(
  sources: ReadonlyArray<string | undefined>,
  knownDocFiles: Iterable<string>,
): Map<string, string> {
  const fileSet = new Set<string>(["identity-agreement.md", "relationship.md", "proactive-preferences.md", ...knownDocFiles]);
  const map = new Map<string, string>();
  for (const src of sources) {
    if (!src) continue;
    for (const file of fileSet) {
      const marker = `## ${file}\n`;
      const idx = src.indexOf(marker);
      if (idx < 0) continue;
      const tail = src.slice(idx + marker.length);
      const nextSec = findNextOuterSectionBoundary(tail, fileSet);
      map.set(file, (nextSec >= 0 ? tail.slice(0, nextSec) : tail).trim());
    }
  }
  return map;
}

export function verifyMainBrainTurnIdentityDelivery(opts: {
  reanchor: boolean;
  kind?: ExternalAgentKind;
  posture?: MainBrainPosture;
  combinedCap: number;
  skillCost: number;
  outOfBand: boolean;
  staticPrompt: string;
  sessionSeed?: string;
  contextDelta?: string;
  surgicalComplete: boolean;
  priorSnap?: IdentityPromptSnapshot;
  curSnap: IdentityPromptSnapshot;
  renderedExcerpts?: ReadonlyMap<string, string>;
}): boolean {
  const { reanchor, kind, combinedCap, skillCost, outOfBand, staticPrompt, sessionSeed, contextDelta, priorSnap, curSnap } = opts;
  const knownDocFiles = new Set<string>([
    "identity-agreement.md", "relationship.md", "proactive-preferences.md",
    ...curSnap.docs.keys(), ...(priorSnap ? priorSnap.docs.keys() : []),
  ]);
  let finalDelivered = "";
  if (reanchor) {
    const nativeSys = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
    const staticWithSkill = staticPrompt.length + (outOfBand ? 0 : skillCost);
    if (nativeSys) {
      const maxSeed = Math.max(0, combinedCap - (outOfBand ? skillCost : staticWithSkill + 2) - INLINE_SESSION_CONTEXT_WRAPPER_CHARS);
      const cappedSeed = sessionSeed ? clipEllipsis(sessionSeed, maxSeed) : "";
      finalDelivered = [staticPrompt, cappedSeed].filter(Boolean).join("\n\n");
    } else {
      const maxSeed = Math.max(0, combinedCap - staticWithSkill - INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS - 2);
      const cappedSeed = sessionSeed ? clipEllipsis(sessionSeed, maxSeed) : "";
      const combined = [staticPrompt, cappedSeed].filter(Boolean).join("\n\n");
      const maxCombined = Math.max(1, combinedCap - INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS - (outOfBand ? 0 : skillCost));
      finalDelivered = clipEllipsis(combined, maxCombined);
    }
  } else {
    if (!opts.surgicalComplete || !contextDelta) return false;
    finalDelivered = contextDelta;
  }

  if (!priorSnap) {
    if (curSnap.userName && !finalDelivered.includes(curSnap.userName)) return false;
    for (const [file, body] of curSnap.docs) {
      if (!extractDocSectionsFromPayload(finalDelivered, file, knownDocFiles, opts.renderedExcerpts).some((sec) => sec.includes(body))) return false;
    }
    return true;
  }

  if (curSnap.userName !== priorSnap.userName) {
    if (curSnap.userName) {
      if (!finalDelivered.includes(curSnap.userName)) return false;
    } else if (!reanchor && !finalDelivered.includes("(cleared)") && !finalDelivered.includes("（已清空）")) {
      return false;
    }
  }
  for (const rmFile of priorSnap.docs.keys()) {
    if (curSnap.docs.has(rmFile)) continue;
    if (!reanchor && !finalDelivered.includes(rmFile)) return false;
    if (reanchor && finalDelivered.includes(`## ${rmFile}\n`)) return false;
  }
  for (const [file, nextBody] of curSnap.docs) {
    const prevBody = priorSnap.docs.get(file);
    if (prevBody === nextBody) continue;
    const sections = extractDocSectionsFromPayload(finalDelivered, file, knownDocFiles, opts.renderedExcerpts);
    if (!sections.length) return false;
    if (prevBody === undefined) {
      if (!sections.some((sec) => sec.includes(nextBody))) return false;
      continue;
    }
    const { p, endNext } = diffSpanBounds(prevBody, nextBody);
    const changedLen = endNext - p;
    const minAnchor = changedLen >= 8 ? 0 : Math.min(6, Math.max(2, 8 - changedLen));
    const lineStart = nextBody.lastIndexOf("\n", Math.max(0, p - 1)) + 1;
    const nlAfter = nextBody.indexOf("\n", endNext);
    const lineEnd = nlAfter >= 0 ? nlAfter : nextBody.length;
    let aStart = p, aEnd = endNext;
    if (p > 0 && endNext === nextBody.length) {
      aStart = Math.max(lineStart, p - minAnchor);
    } else if (p === 0 && endNext < nextBody.length) {
      aEnd = Math.min(lineEnd, endNext + minAnchor);
    } else {
      aStart = Math.max(Math.min(p, lineStart), p - Math.ceil(minAnchor / 2));
      aEnd = Math.min(Math.max(endNext, lineEnd), endNext + Math.floor(minAnchor / 2));
    }
    let snippet = nextBody.slice(aStart, aEnd).trim();
    if (!snippet) {
      snippet = nextBody.slice(Math.max(0, p - minAnchor), Math.min(nextBody.length, endNext + minAnchor)).trim();
    }
    if (snippet ? !sections.some((sec) => sec.includes(snippet)) : !sections.some((sec) => sec === nextBody)) {
      return false;
    }
  }
  return true;
}
