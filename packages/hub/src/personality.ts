import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type {
  HindsightMemoryConfig, IdentityProposal, IdentityRead, IdentitySaved, KuloLanguage,
  PersonalitySettings, PersonalitySnapshot, RelationshipRollbackRequest, RelationshipWriteRequest,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { executeHindsightTool, isSafeMemoryText, plainJson, stripJsonFence, type MemoryCallerContext } from "./hindsight.js";
import { IDENTITY_AGREEMENT_FILE, type KuloIdentityFiles } from "./identity-files.js";
import { PersonalityDoc, forgottenForScope, type PersonalityState, type ForgottenTermEntry } from "./personality-doc.js";
export { PersonalityDoc, defaultPersonalitySettings, type PersonalityState, type ForgottenTermEntry } from "./personality-doc.js";

const BG = BACKGROUND_CONTEXT;
const ASCII_WORD_RE = /^[a-z0-9][a-z0-9 _.-]*[a-z0-9]$|^[a-z0-9]{2,}$/i;

export interface RelationshipReviewDecision { content: string | null; summary?: string; defer?: boolean; skipReason?: string }
export interface MemoryForgetHost {
  addForgottenTerm: (term: string, reason?: string) => Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }>;
  forgetFromRelationship: (term: string, reason?: string) => Promise<{ removedLines: number }>;
  forgetFromWorkingMemory?: (term: string, reason?: string) => Promise<{ removedRecords: number }>;
  forgetFromBuiltinMemory?: (term: string) => Promise<{ removedRecords: number }>;
  getMemoryConfig: () => HindsightMemoryConfig;
}
export interface MemoryForgetOutcome {
  term: string; tombstoneAdded: boolean; totalForgottenTerms: number; relationshipRemovedLines: number; relationshipFilePreserved: true;
  workingMemoryRemovedRecords?: number; builtinMemoryRemovedRecords?: number;
  privateMemoriesScanned: number; privateMemoriesInvalidated: number; hindsightSkipped?: string;
}

export function normalizeForgetTerm(raw: string): { term: string; normalized: string } {
  const term = String(raw ?? "").replace(/\s+/g, " ").trim();
  const len = [...term].length;
  if (len < 2 || len > 120 || /[\x00-\x1f\x7f]/.test(term)) throw new Error("遗忘词条长度须在 2 到 120 个字符之间。");
  return { term, normalized: term.toLowerCase() };
}
export function matchesForgottenTerm(text: string, term: string): boolean {
  const clean = term ? term.replace(/\s+/g, " ").trim() : "";
  if (!text || !clean) return false;
  return ASCII_WORD_RE.test(clean)
    ? new RegExp(`(?<![a-z0-9])${clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(text)
    : text.toLowerCase().includes(clean.toLowerCase());
}
export const findMatchingForgottenTerm = (text: string, terms: readonly ForgottenTermEntry[]) =>
  terms.find((e) => matchesForgottenTerm(text, e.term));

function filterRelationshipLines(markdown: string, terms: readonly string[], hideRevoked = false) {
  // Include headings and formatted text. A rollback can restore a previously revoked line.
  const plain = (text: string) => text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff*`~]|__/g, "").replace(/\s+/g, " ").trim();
  const needles = terms.map(term => ({ term, plain: plain(term) }));
  let removedLines = 0;
  const kept = markdown.replace(/\r\n?/g, "\n").split("\n").filter((line) => {
    const revoked = hideRevoked && /(?<!~)~~(?!~).+?~~|<del\b/i.test(line);
    const text = plain(line);
    if (!revoked && !needles.some(n => matchesForgottenTerm(line, n.term) || matchesForgottenTerm(text, n.plain))) return true;
    removedLines += 1;
    return false;
  });
  if (!removedLines) return { content: markdown, removedLines };
  return { content: kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + (markdown.endsWith("\n") ? "\n" : ""), removedLines };
}
export const stripForgottenLinesFromMarkdown = (markdown: string, term: string) => filterRelationshipLines(markdown, [term]);
export const stripAllForgottenTermsFromMarkdown = (markdown: string, terms: readonly ForgottenTermEntry[]) =>
  filterRelationshipLines(markdown, terms.map(e => e.term));
export const relationshipForModel = (markdown: string, terms: readonly ForgottenTermEntry[]) =>
  filterRelationshipLines(markdown, terms.map(e => e.term), true).content;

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
    const toks = norm.match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{3,}/gu) ?? [];
    return !toks.length || Math.max(0, ...newLines.map((c) => toks.filter((t) => c.includes(t)).length)) / toks.length < 0.6;
  }).length;
  return missing / oldLines.length > 0.5 ? { blocked: true, reason: "检测到协作关系大幅删减，已自动保留原文档" } : { blocked: false };
}

export function validateRelationshipReviewDecision(
  rawText: string, currentContent: string, forgottenTerms: readonly ForgottenTermEntry[],
): RelationshipReviewDecision {
  const d: unknown = JSON.parse(stripJsonFence(rawText));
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

export async function executeMemoryForget(o: {
  term: string; reason?: string; host: MemoryForgetHost; caller: MemoryCallerContext; signal?: AbortSignal;
}): Promise<MemoryForgetOutcome> {
  if (o.caller.role !== "router") throw new Error("只有主智能体可以执行个人记忆遗忘操作。");
  const { term } = normalizeForgetTerm(o.term);
  const cleanReason = o.reason?.trim().slice(0, 200) || undefined;
  const { host } = o;
  const tombstone = await host.addForgottenTerm(term, cleanReason);
  const rel = await host.forgetFromRelationship(term, cleanReason);
  const wm = await host.forgetFromWorkingMemory?.(term, cleanReason);
  const builtin = await host.forgetFromBuiltinMemory?.(term);
  const base = compact({
    term: tombstone.entry.term, tombstoneAdded: tombstone.added, totalForgottenTerms: tombstone.total,
    relationshipRemovedLines: rel.removedLines, relationshipFilePreserved: true as const,
    workingMemoryRemovedRecords: wm?.removedRecords,
    builtinMemoryRemovedRecords: builtin?.removedRecords,
  });
  const config = host.getMemoryConfig();
  if (!config.enabled) return { ...base, privateMemoriesScanned: 0, privateMemoriesInvalidated: 0, hindsightSkipped: "memory_disabled" };
  let scanned = 0;
  let invalidated = 0;
  let hindsightSkipped: string | undefined;
  try {
    const recall = await executeHindsightTool({
      toolName: "hindsight_recall", bank: "private", args: { query: term, budget: "high", max_tokens: 4000 },
      config, caller: o.caller, signal: o.signal,
    });
    if (recall.isError) {
      hindsightSkipped = recall.text.slice(0, 200);
    } else {
      const parsed = JSON.parse(recall.text) as { results?: Array<{ id?: unknown; text?: unknown }> };
      const items = Array.isArray(parsed.results) ? parsed.results : [];
      scanned = items.length;
      const seen = new Set<string>();
      for (const item of items) {
        if (invalidated >= 20) break;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || seen.has(id) || typeof item.text !== "string" || !matchesForgottenTerm(item.text, term)) continue;
        seen.add(id);
        const inv = await executeHindsightTool({
          toolName: "hindsight_invalidate_memory", bank: "private",
          args: { memory_id: id, reason: cleanReason ?? `用户要求遗忘「${term}」` }, config, caller: o.caller, signal: o.signal,
        });
        if (!inv.isError) invalidated += 1;
      }
    }
  } catch (err) {
    hindsightSkipped = err instanceof Error ? err.message.slice(0, 200) : "hindsight_unavailable";
  }
  return compact({ ...base, privateMemoriesScanned: scanned, privateMemoriesInvalidated: invalidated, hindsightSkipped });
}

const wellFormedUtf8 = (v: string) => Buffer.from(v, "utf8").toString("utf8") === v;

export interface KuloPersonalityOptions {
  harness: Harness; identityFiles: KuloIdentityFiles; now?: () => number;
  onChanged?: () => void | Promise<void>;
}

// Older private review conversations still need to be excluded from user history.
const cp16 = (_v: unknown, _o: unknown, i: { deltasSinceBase: number }) => i.deltasSinceBase >= 16;
export const RelationshipReviewsDoc = defineDoc<{ conversationIds: number[] } & JsonObject>({
  kind: "kulo.relationship-reviews", version: 1, scope: "session", initial: () => ({ conversationIds: [] }), checkpointWhen: cp16,
});

export class PersonalityError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "PersonalityError";
  }
}
function invalid(msg: string): never {
  throw new PersonalityError(400, "invalid_personality", msg);
}
function validateText(value: unknown, label: string, byteLimit: number): string {
  if (typeof value !== "string" || value.includes("\0") || !wellFormedUtf8(value) || Buffer.byteLength(value, "utf8") > byteLimit) {
    invalid(`${label}无效或超出长度限制。`);
  }
  return value;
}
function parseSettings(value: unknown): PersonalitySettings {
  if (!isRecord(value) || !isRecord(value.relationshipUpdate) || typeof value.recentWorkEnabled !== "boolean") invalid("个性设置无效。");
  const r = value.relationshipUpdate;
  if (typeof r.enabled !== "boolean" || typeof r.intervalDays !== "number" || !Number.isInteger(r.intervalDays) || r.intervalDays < 1 || r.intervalDays > 365) {
    invalid("请设置有效的更新间隔。");
  }
  if (r.enabled) invalid("协作关系已改为手动维护，请在设置中审阅并保存。");
  return { relationshipUpdate: { enabled: false, intervalDays: r.intervalDays }, recentWorkEnabled: value.recentWorkEnabled };
}

function hasLegacyReview(state: PersonalityState): boolean {
  const schedule = state.settings.relationshipUpdate;
  return schedule.enabled || Object.hasOwn(schedule, "time") || Object.hasOwn(schedule, "timeZone")
    || !!state.pendingUpdate || state.relationshipStatus.nextRunAt != null;
}

function retireLegacyReview(state: PersonalityState): void {
  if (!hasLegacyReview(state)) return;
  // Never replay a machine-generated draft into the user-owned file, even on recovery.
  state.settings.relationshipUpdate = { enabled: false, intervalDays: state.settings.relationshipUpdate.intervalDays };
  state.relationshipStatus.nextRunAt = null;
  state.pendingUpdate = null;
  state.revision++;
}

export class KuloPersonality {
  readonly #o: KuloPersonalityOptions;
  readonly #q = new SerialQueue();

  constructor(options: KuloPersonalityOptions) {
    this.#o = options;
  }
  #now = () => this.#o.now?.() ?? Date.now();
  #changed = async () => void (await this.#o.onChanged?.());
  #commit = <T>(fn: (state: PersonalityState) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc) as unknown as PersonalityState), BG);

  async #state(): Promise<PersonalityState> {
    const state = await this.#o.harness.snapshot(PersonalityDoc, BG);
    if (!state) return plainJson(PersonalityDoc.definition.initial());
    if (!hasLegacyReview(state)) return plainJson(state);
    await this.#commit(retireLegacyReview);
    return plainJson((await this.#o.harness.snapshot(PersonalityDoc, BG))!);
  }
  async snapshot(): Promise<PersonalitySnapshot> {
    return this.#snapshotFrom(await this.#state());
  }
  async #snapshotFrom(state: PersonalityState): Promise<PersonalitySnapshot> {
    const proposal = state.identityProposal;
    if (proposal) {
      const canonical = await this.#o.identityFiles.read(IDENTITY_AGREEMENT_FILE);
      if (canonical.exists && canonical.content === proposal.content) {
        await this.#commit((latest) => {
          if (latest.identityProposal?.id === proposal.id) latest.identityProposal = null;
        });
        state = await this.#state();
      }
    }
    return { revision: state.revision, settings: state.settings, relationshipStatus: state.relationshipStatus, identityProposal: state.identityProposal };
  }
  async start(): Promise<void> {
    await this.#commit(retireLegacyReview);
  }
  async close(): Promise<void> {
    await this.#q.drain();
  }

  updateSettings(expectedRevision: number, value: unknown): Promise<PersonalitySnapshot> {
    const next = parseSettings(value);
    return this.#q.run(async () => {
      await this.#commit((state) => {
        if (expectedRevision !== state.revision) throw new PersonalityError(409, "personality_conflict", "个性设置已更新，当前草稿已保留。");
        if (JSON.stringify(state.settings) === JSON.stringify(next)) return;
        Object.assign(state, { settings: plainJson(next), revision: state.revision + 1 });
      });
      await this.#changed();
      return this.snapshot();
    });
  }
  readIdentity(options?: { language?: KuloLanguage }): Promise<IdentityRead> {
    return this.#o.identityFiles.read(IDENTITY_AGREEMENT_FILE, options);
  }
  async context(projectId?: string): Promise<{ identityAgreement: string; relationship: string; recentWorkEnabled: boolean }> {
    const [identity, relationship] = await Promise.all([this.readIdentity(), this.#o.identityFiles.read("relationship.md")]);
    const state = await this.#state();
    return {
      identityAgreement: identity.content, relationship: relationshipForModel(relationship.content, forgottenForScope(state, projectId, "relationship")),
      recentWorkEnabled: state.settings.recentWorkEnabled,
    };
  }
  async proposeIdentity(content: string, summary: string): Promise<IdentityProposal> {
    content = validateText(content, "身份约定", 65_536);
    summary = validateText(summary, "修改说明", 2_000).trim();
    if (!summary || [...summary].length > 500) invalid("修改说明不能为空且不超过 500 字。");
    const proposal: IdentityProposal = { id: randomUUID(), content, summary, expected: (await this.readIdentity()).version };
    await this.#commit((s) => void (s.identityProposal = proposal));
    await this.#changed();
    return proposal;
  }
  async dismissIdentityProposal(id: string): Promise<PersonalitySnapshot> {
    await this.#commit((s) => {
      if (s.identityProposal && s.identityProposal.id !== id) throw new PersonalityError(409, "personality_conflict", "身份修改建议已更新，请重新加载。");
      s.identityProposal = null;
    });
    await this.#changed();
    return this.snapshot();
  }

  #mutateRel = (op: () => Promise<IdentitySaved>): Promise<IdentitySaved> =>
    this.#q.run(async () => {
      const saved = await op();
      if (!saved.unchanged) await this.#commit((s) => void (s.relationshipStatus.lastUpdatedAt = this.#now()));
      await this.#changed();
      return saved;
    });
  saveRelationship(request: RelationshipWriteRequest): Promise<IdentitySaved> {
    return this.#mutateRel(() => this.#o.identityFiles.saveRelationship(request));
  }
  rollbackRelationship(request: RelationshipRollbackRequest): Promise<IdentitySaved> {
    return this.#mutateRel(() => this.#o.identityFiles.rollbackRelationship(request));
  }
  async getForgottenTerms(projectId?: string, source?: "relationship"): Promise<ForgottenTermEntry[]> {
    return plainJson(forgottenForScope(await this.#state(), projectId, source));
  }
  addForgottenTerm(rawTerm: string, reason?: string): Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }> {
    const { term, normalized } = normalizeForgetTerm(rawTerm), cleanReason = reason?.trim().slice(0, 200) || undefined;
    return this.#q.run(async () => {
      const outcome = await this.#commit((state) => {
        const list = state.forgottenTerms ?? [], existing = list.find((item) => item.normalized === normalized);
        if (existing) return { added: false, entry: plainJson(existing), total: list.length };
        const entry: ForgottenTermEntry = compact({ term, normalized, reason: cleanReason, addedAt: this.#now() });
        // Revocations must outlive every retained source that could be rebuilt from the conversation.
        state.forgottenTerms = [...list, entry];
        return { added: true, entry: plainJson(entry), total: state.forgottenTerms.length };
      });
      if (outcome.added) await this.#changed();
      return outcome;
    });
  }
  async forgetFromRelationship(term: string, reason?: string): Promise<{ removedLines: number }> {
    // The tombstone masks current and future reads, even after a user rollback or a directory change.
    await this.addForgottenTerm(term, reason);
    const current = await this.#o.identityFiles.read("relationship.md");
    return { removedLines: current.exists ? stripForgottenLinesFromMarkdown(current.content, term).removedLines : 0 };
  }
}
