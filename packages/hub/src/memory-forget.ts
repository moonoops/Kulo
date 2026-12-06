import type { HindsightMemoryConfig } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { executeHindsightTool, isSafeMemoryText, type MemoryCallerContext } from "./hindsight.js";

export interface ForgottenTermEntry { term: string; normalized: string; reason?: string; addedAt: number }
export const MAX_FORGOTTEN_TERMS = 64;
const ASCII_WORD_TERM_RE = /^[a-z0-9][a-z0-9 _.-]*[a-z0-9]$|^[a-z0-9]{2,}$/i;

export function normalizeForgetTerm(raw: string): { term: string; normalized: string } {
  const term = String(raw ?? "").replace(/\s+/g, " ").trim();
  if ([...term].length < 2 || [...term].length > 120 || /[\x00-\x1f\x7f]/.test(term)) {
    throw new Error("遗忘词条长度须在 2 到 120 个字符之间。");
  }
  return { term, normalized: term.toLowerCase() };
}

export function matchesForgottenTerm(text: string, term: string): boolean {
  const clean = term ? term.replace(/\s+/g, " ").trim() : "";
  if (!text || !clean) return false;
  return ASCII_WORD_TERM_RE.test(clean)
    ? new RegExp(`(?<![a-z0-9])${clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(text)
    : text.toLowerCase().includes(clean.toLowerCase());
}

export const findMatchingForgottenTerm = (text: string, terms: readonly ForgottenTermEntry[]) =>
  terms.find((e) => matchesForgottenTerm(text, e.term));

export function stripForgottenLinesFromMarkdown(markdown: string, term: string): { content: string; removedLines: number } {
  let removedLines = 0;
  const kept = markdown.replace(/\r\n?/g, "\n").split("\n").filter((line) => {
    const t = line.trim();
    if (t && !t.startsWith("#") && matchesForgottenTerm(line, term)) { removedLines += 1; return false; }
    return true;
  });
  return { content: kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + (markdown.endsWith("\n") ? "\n" : ""), removedLines };
}

export const stripAllForgottenTermsFromMarkdown = (markdown: string, terms: readonly ForgottenTermEntry[]) =>
  terms.reduce((acc, e) => {
    const res = stripForgottenLinesFromMarkdown(acc.content, e.term);
    return { content: res.content, removedLines: acc.removedLines + res.removedLines };
  }, { content: markdown, removedLines: 0 });

const substantiveLines = (md: string): string[] =>
  md.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => l.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").trim())
    .filter((l) => l.length >= 4 && !l.startsWith("#") && !/^[-*_]{3,}$/.test(l));

export function checkRelationshipAntiWipe(previous: string, next: string): { blocked: boolean; reason?: string } {
  const oldLines = substantiveLines(previous);
  if (oldLines.length < 8 || next.trim().length >= previous.trim().length * 0.6) return { blocked: false };
  const newLines = substantiveLines(next).map((l) => l.toLowerCase());
  const fullLower = next.trim().toLowerCase().replace(/\s+/g, " ");
  const missing = oldLines.filter((old) => {
    const norm = old.toLowerCase().replace(/\s+/g, " ");
    if (fullLower.includes(norm)) return false;
    const tokens = norm.match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{3,}/gu) ?? [];
    return !tokens.length || Math.max(0, ...newLines.map((c) => tokens.filter((t) => c.includes(t)).length)) / tokens.length < 0.6;
  }).length;
  return missing / oldLines.length > 0.5 ? { blocked: true, reason: "检测到协作关系大幅删减，已自动保留原文档" } : { blocked: false };
}

export interface RelationshipReviewDecision { content: string | null; summary?: string; defer?: boolean; skipReason?: string }

export function validateRelationshipReviewDecision(
  rawText: string, currentContent: string, forgottenTerms: readonly ForgottenTermEntry[],
): RelationshipReviewDecision {
  const d: unknown = JSON.parse(rawText.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
  if (!isRecord(d) || !("content" in d) || (d.content !== null && typeof d.content !== "string")) throw new Error("主模型返回的协作关系格式无效。");
  if ("defer" in d && (typeof d.defer !== "boolean" || (d.defer && d.content !== null))) throw new Error("主模型返回的协作关系推迟决定无效。");
  const summary = typeof d.summary === "string" ? d.summary.slice(0, 500) : "整理协作关系";
  if (d.defer === true) return { content: null, summary, defer: true };
  if (d.content === null) return { content: null, summary };
  if (!isSafeMemoryText(d.content)) throw new Error("协作关系结果包含不适合保存的敏感内容。");
  const stripped = forgottenTerms.length ? stripAllForgottenTermsFromMarkdown(d.content, forgottenTerms).content : d.content;
  const antiWipe = checkRelationshipAntiWipe(currentContent, stripped);
  return antiWipe.blocked ? { content: null, summary, skipReason: antiWipe.reason } : { content: stripped, summary };
}

export interface MemoryForgetHost {
  addForgottenTerm: (term: string, reason?: string) => Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }>;
  forgetFromRelationship: (term: string, reason?: string) => Promise<{ removedLines: number }>;
  forgetFromWorkingMemory?: (term: string, reason?: string) => Promise<{ removedRecords: number }>;
  forgetFromBuiltinMemory?: (term: string) => Promise<{ removedRecords: number }>;
  getMemoryConfig: () => HindsightMemoryConfig;
}
export interface MemoryForgetOutcome {
  term: string; tombstoneAdded: boolean; totalForgottenTerms: number; relationshipRemovedLines: number;
  workingMemoryRemovedRecords?: number; builtinMemoryRemovedRecords?: number;
  privateMemoriesScanned: number; privateMemoriesInvalidated: number; hindsightSkipped?: string;
}

export async function executeMemoryForget(options: {
  term: string; reason?: string; host: MemoryForgetHost; caller: MemoryCallerContext; signal?: AbortSignal;
}): Promise<MemoryForgetOutcome> {
  if (options.caller.role !== "router") throw new Error("只有主智能体可以执行个人记忆遗忘操作。");
  const { term } = normalizeForgetTerm(options.term), cleanReason = options.reason?.trim().slice(0, 200) || undefined;
  const tombstone = await options.host.addForgottenTerm(term, cleanReason);
  const rel = await options.host.forgetFromRelationship(term, cleanReason);
  const wm = await options.host.forgetFromWorkingMemory?.(term, cleanReason);
  const builtin = await options.host.forgetFromBuiltinMemory?.(term);
  const base = compact({
    term: tombstone.entry.term, tombstoneAdded: tombstone.added, totalForgottenTerms: tombstone.total,
    relationshipRemovedLines: rel.removedLines, workingMemoryRemovedRecords: wm?.removedRecords,
    builtinMemoryRemovedRecords: builtin?.removedRecords,
  });
  const memoryConfig = options.host.getMemoryConfig();
  if (!memoryConfig.enabled) return { ...base, privateMemoriesScanned: 0, privateMemoriesInvalidated: 0, hindsightSkipped: "memory_disabled" };

  let scanned = 0, invalidated = 0, hindsightSkipped: string | undefined;
  try {
    const recall = await executeHindsightTool({
      toolName: "hindsight_recall", bank: "private", args: { query: term, budget: "high", max_tokens: 4000 },
      config: memoryConfig, caller: options.caller, signal: options.signal,
    });
    if (recall.isError) hindsightSkipped = recall.text.slice(0, 200);
    else {
      const items = Array.isArray((JSON.parse(recall.text) as { results?: unknown }).results)
        ? ((JSON.parse(recall.text) as { results: Array<{ id?: unknown; text?: unknown }> }).results) : [];
      scanned = items.length;
      const seenIds = new Set<string>();
      for (const item of items) {
        if (invalidated >= 20) break;
        const id = typeof item.id === "string" ? item.id.trim() : "", text = typeof item.text === "string" ? item.text : "";
        if (!id || seenIds.has(id) || !matchesForgottenTerm(text, term)) continue;
        seenIds.add(id);
        const inv = await executeHindsightTool({
          toolName: "hindsight_invalidate_memory", bank: "private",
          args: { memory_id: id, reason: cleanReason ?? `用户要求遗忘「${term}」` },
          config: memoryConfig, caller: options.caller, signal: options.signal,
        });
        if (!inv.isError) invalidated += 1;
      }
    }
  } catch (err) { hindsightSkipped = err instanceof Error ? err.message.slice(0, 200) : "hindsight_unavailable"; }
  return compact({ ...base, privateMemoriesScanned: scanned, privateMemoriesInvalidated: invalidated, hindsightSkipped });
}
