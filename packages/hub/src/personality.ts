import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry, UserEntry, defineDoc,
  type ConversationId, type Cursor, type EntryId, type Harness, type JsonObject,
} from "@earendil-works/pi-durable";
import type {
  HindsightMemoryConfig, IdentityProposal, IdentityRead, IdentitySaved, IdentityVersion, KuloLanguage,
  PersonalitySettings, PersonalitySnapshot, RelationshipRollbackRequest, RelationshipUpdateSettings,
  RelationshipUpdateStatus, RelationshipWriteRequest,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { executeHindsightTool, isSafeMemoryText, type MemoryCallerContext } from "./hindsight.js";
import { entryTimestamp, extractDisplayMessages } from "./hub-display-projection.js";
import { IDENTITY_AGREEMENT_FILE, IdentityFilesError, KuloIdentityFiles } from "./identity-files.js";
import { KuloStateDoc, WorkerRelayEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

const BG = BACKGROUND_CONTEXT;
const DAY_MS = 86_400_000;
const DEFER_MS = 900_000;
const ASCII_WORD_RE = /^[a-z0-9][a-z0-9 _.-]*[a-z0-9]$|^[a-z0-9]{2,}$/i;
const cloneDurable = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const MAX_FORGOTTEN_TERMS = 64;

export interface ForgottenTermEntry { term: string; normalized: string; reason?: string; addedAt: number }
export interface RelationshipReviewDecision { content: string | null; summary?: string; defer?: boolean; skipReason?: string }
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

export function stripForgottenLinesFromMarkdown(markdown: string, term: string): { content: string; removedLines: number } {
  let removedLines = 0;
  const kept = markdown.replace(/\r\n?/g, "\n").split("\n").filter((line) => {
    const t = line.trim();
    if (!t || t.startsWith("#") || !matchesForgottenTerm(line, term)) return true;
    removedLines += 1;
    return false;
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
    const toks = norm.match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{3,}/gu) ?? [];
    return !toks.length || Math.max(0, ...newLines.map((c) => toks.filter((t) => c.includes(t)).length)) / toks.length < 0.6;
  }).length;
  return missing / oldLines.length > 0.5 ? { blocked: true, reason: "检测到协作关系大幅删减，已自动保留原文档" } : { blocked: false };
}

export function validateRelationshipReviewDecision(
  rawText: string, currentContent: string, forgottenTerms: readonly ForgottenTermEntry[],
): RelationshipReviewDecision {
  const d: unknown = JSON.parse(rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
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
    relationshipRemovedLines: rel.removedLines, workingMemoryRemovedRecords: wm?.removedRecords,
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

export const defaultPersonalitySettings = (): PersonalitySettings => ({
  relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true,
});
export const nextRelationshipRun = (after: number, schedule: RelationshipUpdateSettings): number =>
  after + schedule.intervalDays * DAY_MS;
const hasLegacySchedule = (s: unknown): boolean => isRecord(s) && (Object.hasOwn(s, "time") || Object.hasOwn(s, "timeZone"));
const wellFormedUtf8 = (v: string) => Buffer.from(v, "utf8").toString("utf8") === v;

interface PendingRelationshipUpdate {
  id: string; expected: IdentityVersion; content: string; summary: string;
  cursor: number; checkedAt: number; settingsRevision: number;
}
export interface PersonalityState {
  revision: number; settings: PersonalitySettings; relationshipStatus: RelationshipUpdateStatus;
  sourceCursor: number; identityProposal: IdentityProposal | null;
  pendingUpdate: PendingRelationshipUpdate | null; forgottenTerms?: ForgottenTermEntry[];
}
export interface RelationshipEvidenceProgress { cursor: number; entries: Record<string, number>; reports: Record<string, string> }
export interface KuloPersonalityOptions {
  harness: Harness; identityFiles: KuloIdentityFiles; now?: () => number;
  canReviewRelationship?: () => Promise<boolean>; isUsageCapped?: () => boolean;
  collectRelationshipInput: (since: number) => Promise<{ cursor: number; content: string }>;
  reviewRelationship: (input: { current: string; updates: string; signal: AbortSignal }) => Promise<RelationshipReviewDecision>;
  onChanged?: () => void | Promise<void>; onError?: (error: unknown) => void;
}

const cp16 = (_v: unknown, _o: unknown, i: { deltasSinceBase: number }) => i.deltasSinceBase >= 16;
export const PersonalityDoc = defineDoc<PersonalityState & JsonObject>({
  kind: "kulo.personality", version: 1, scope: "session", checkpointWhen: cp16,
  initial: () => ({
    revision: 1, settings: defaultPersonalitySettings(),
    relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" as const },
    sourceCursor: 0, identityProposal: null, pendingUpdate: null, forgottenTerms: [],
  }) as unknown as PersonalityState & JsonObject,
});
export const RelationshipReviewsDoc = defineDoc<{ conversationIds: number[] } & JsonObject>({
  kind: "kulo.relationship-reviews", version: 1, scope: "session", initial: () => ({ conversationIds: [] }), checkpointWhen: cp16,
});
export const RelationshipEvidenceDoc = defineDoc<(RelationshipEvidenceProgress & { pending: RelationshipEvidenceProgress | null }) & JsonObject>({
  kind: "kulo.relationship-evidence", version: 1, scope: "session", initial: () => ({ cursor: 0, entries: {}, reports: {}, pending: null }), checkpointWhen: cp16,
});

const isActiveTopic = (t: { deletedAt?: number; archived?: boolean; archivedFromRoot?: boolean } | undefined) =>
  Boolean(t && !t.deletedAt && (!t.archived || t.archivedFromRoot));

export async function collectRelationshipInput(harness: Harness, since: number): Promise<{ cursor: number; content: string }> {
  const progress = await harness.commit(async (tx) => {
    const doc = await tx.doc(RelationshipEvidenceDoc);
    if (doc.pending?.cursor === since) Object.assign(doc, { cursor: since, entries: doc.pending.entries, reports: doc.pending.reports, pending: null });
    if (doc.cursor !== since) throw new Error("协作关系的来源进度不一致，请重新检查。");
    return { cursor: doc.cursor, entries: { ...doc.entries }, reports: { ...doc.reports } };
  }, BG);
  const state = await harness.snapshot(KuloStateDoc, BG);
  const candidates: Array<{ key: string; ord: number; text: string; apply: () => void }> = [];

  for (const topic of Object.values(state?.topics ?? {}).filter(isActiveTopic)) {
    const conv = await harness.conversation(topic.conversationId as ConversationId, BG);
    if (!conv) continue;
    const cid = String(topic.conversationId);
    let cursor: Cursor | undefined;
    let scanned = 0;
    do {
      const page = await conv.entries({ minEntryId: ((progress.entries[cid] ?? 0) + 1) as EntryId, order: "ascending" }, 100, cursor, BG);
      for (const entry of page.items) {
        const ev = VoiceTranscriptEntry.is(entry)
          ? [{ role: entry.data.role, text: entry.data.text }]
          : UserEntry.is(entry) || KuloUserEntry.is(entry) || AssistantEntry.is(entry) || WorkerRelayEntry.is(entry)
            ? extractDisplayMessages([entry]) : [];
        const at = entryTimestamp(entry) ?? 0;
        const text = ev
          .filter((m) => ["user", "assistant", "relay"].includes(m.role) && m.text.trim() && isSafeMemoryText(m.text))
          .map((m) => `[${topic.title} / ${m.role}${at ? ` / ${new Date(at).toISOString()}` : ""}]\n${m.text.slice(0, 2500)}`)
          .join("\n\n");
        const eid = Number(entry.id);
        candidates.push({ key: cid, ord: eid, text, apply: () => void (progress.entries[cid] = eid) });
      }
      scanned += page.items.length;
      cursor = page.next;
    } while (cursor && scanned < 2000);
  }
  for (const ticket of Object.values(state?.tickets ?? {})) {
    const report = ticket.latestReport;
    const topic = ticket.originTopicId ? state?.topics?.[ticket.originTopicId] : undefined;
    if (!report || (topic && !isActiveTopic(topic))) continue;
    const reportKey = createHash("sha256").update(JSON.stringify([report.at, report.state, report.summary])).digest("hex");
    if (progress.reports[ticket.id] === reportKey) continue;
    const text = isSafeMemoryText(report.summary) ? `[任务 ${ticket.title} / ${report.state}]\n${report.summary.slice(0, 1200)}` : "";
    candidates.push({ key: `~${ticket.id}`, ord: 0, text, apply: () => void (progress.reports[ticket.id] = reportKey) });
  }
  candidates.sort((a, b) => a.key.localeCompare(b.key) || a.ord - b.ord);
  const selected: string[] = [];
  let size = 0;
  for (const c of candidates) {
    if (size + c.text.length > 48_000 && selected.length) break;
    c.apply();
    if (c.text) {
      selected.push(c.text);
      size += c.text.length;
    }
  }
  const nextCursor = Math.max(Date.now(), since + 1);
  await harness.commit(async (tx) => {
    (await tx.doc(RelationshipEvidenceDoc)).pending = { cursor: nextCursor, entries: progress.entries, reports: progress.reports };
  }, BG);
  return { cursor: nextCursor, content: selected.join("\n\n") };
}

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
  return { relationshipUpdate: { enabled: r.enabled, intervalDays: r.intervalDays }, recentWorkEnabled: value.recentWorkEnabled };
}

export class KuloPersonality {
  readonly #o: KuloPersonalityOptions;
  readonly #abort = new AbortController();
  readonly #q = new SerialQueue();
  #timer: ReturnType<typeof setInterval> | undefined;
  #active: Promise<PersonalitySnapshot> | undefined;
  #closed = false;

  constructor(options: KuloPersonalityOptions) {
    this.#o = options;
  }
  #now = () => this.#o.now?.() ?? Date.now();
  #changed = async () => void (await this.#o.onChanged?.());
  #ready = async () => !this.#closed && (await this.#o.canReviewRelationship?.() ?? true) && !this.#closed;
  #commit = <T>(fn: (state: PersonalityState) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc) as unknown as PersonalityState), BG);

  async #state(): Promise<PersonalityState> {
    const state = await this.#o.harness.snapshot(PersonalityDoc, BG);
    if (!state) return cloneDurable(PersonalityDoc.definition.initial());
    if (hasLegacySchedule(state.settings.relationshipUpdate)) {
      await this.#commit((cur) => {
        if (!hasLegacySchedule(cur.settings.relationshipUpdate)) return;
        const prevRev = cur.revision;
        const next = parseSettings(cur.settings);
        const st = cur.relationshipStatus;
        Object.assign(cur, { settings: next, revision: prevRev + 1 });
        if (cur.pendingUpdate?.settingsRevision === prevRev) cur.pendingUpdate.settingsRevision = cur.revision;
        st.nextRunAt = !next.relationshipUpdate.enabled ? null
          : st.lastCheckedAt !== null ? nextRelationshipRun(st.lastCheckedAt, next.relationshipUpdate)
          : st.nextRunAt !== null && st.nextRunAt <= this.#now() ? st.nextRunAt
          : nextRelationshipRun(this.#now(), next.relationshipUpdate);
      });
      return cloneDurable((await this.#o.harness.snapshot(PersonalityDoc, BG))!);
    }
    return cloneDurable(state);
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
    if (this.#closed || this.#timer) return;
    await this.#commit(() => {});
    const tick = () => {
      if (this.#closed || this.#active) return;
      void this.#o.harness.snapshot(PersonalityDoc, BG).then((raw) => {
        if (this.#closed || !raw) return;
        const due = raw.pendingUpdate || (raw.relationshipStatus.nextRunAt !== null && raw.relationshipStatus.nextRunAt <= this.#now());
        if (!hasLegacySchedule(raw.settings.relationshipUpdate) && (!raw.settings.relationshipUpdate.enabled || this.#o.isUsageCapped?.() || !due)) return;
        return this.checkRelationship();
      }).catch((err) => (this.#o.onError ? this.#o.onError(err) : console.error("Kulo 协作关系更新未完成。", err)));
    };
    this.#timer = setInterval(tick, 30_000);
    this.#timer.unref();
    tick();
  }
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#abort.abort();
    await this.#active;
    await this.#q.drain();
  }

  updateSettings(expectedRevision: number, value: unknown): Promise<PersonalitySnapshot> {
    const next = parseSettings(value);
    return this.#q.run(async () => {
      await this.#commit((state) => {
        if (expectedRevision !== state.revision) throw new PersonalityError(409, "personality_conflict", "个性设置已更新，当前草稿已保留。");
        if (JSON.stringify(state.settings) === JSON.stringify(next)) return;
        const schedChanged = JSON.stringify(state.settings.relationshipUpdate) !== JSON.stringify(next.relationshipUpdate);
        Object.assign(state, { settings: cloneDurable(next), revision: state.revision + 1, pendingUpdate: null });
        if (schedChanged) state.relationshipStatus.nextRunAt = next.relationshipUpdate.enabled ? nextRelationshipRun(this.#now(), next.relationshipUpdate) : null;
      });
      await this.#changed();
      return this.snapshot();
    });
  }
  readIdentity(options?: { language?: KuloLanguage }): Promise<IdentityRead> {
    return this.#o.identityFiles.read(IDENTITY_AGREEMENT_FILE, options);
  }
  async context(): Promise<{ identityAgreement: string; relationship: string; recentWorkEnabled: boolean }> {
    const [identity, relationship, state] = await Promise.all([this.readIdentity(), this.#o.identityFiles.read("relationship.md"), this.#state()]);
    return { identityAgreement: identity.content, relationship: relationship.content, recentWorkEnabled: state.settings.recentWorkEnabled };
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
  async getForgottenTerms(): Promise<ForgottenTermEntry[]> {
    return cloneDurable((await this.#state()).forgottenTerms ?? []);
  }
  addForgottenTerm(rawTerm: string, reason?: string): Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }> {
    const { term, normalized } = normalizeForgetTerm(rawTerm);
    const cleanReason = reason?.trim().slice(0, 200) || undefined;
    return this.#q.run(async () => {
      const outcome = await this.#commit((state) => {
        const list = [...(state.forgottenTerms ?? [])];
        const existing = list.find((item) => item.normalized === normalized);
        if (existing) return { added: false, entry: cloneDurable(existing), total: list.length };
        const entry: ForgottenTermEntry = compact({ term, normalized, reason: cleanReason, addedAt: this.#now() });
        state.forgottenTerms = [...list, entry].slice(-MAX_FORGOTTEN_TERMS);
        return { added: true, entry: cloneDurable(entry), total: state.forgottenTerms.length };
      });
      if (outcome.added) await this.#changed();
      return outcome;
    });
  }
  async forgetFromRelationship(term: string, reason?: string): Promise<{ removedLines: number }> {
    const current = await this.#o.identityFiles.read("relationship.md");
    if (!current.exists || !current.content.trim()) return { removedLines: 0 };
    const { content, removedLines } = stripForgottenLinesFromMarkdown(current.content, term);
    if (!removedLines) return { removedLines: 0 };
    await this.saveRelationship({ expected: current.version, content, summary: reason ? `遗忘「${term}」（${reason.slice(0, 120)}）` : `遗忘关于「${term}」的记录` });
    return { removedLines };
  }
  checkRelationship(options: { force?: boolean } = {}): Promise<PersonalitySnapshot> {
    return (this.#active ??= this.#check(options.force === true).finally(() => void (this.#active = undefined)));
  }

  async #check(force: boolean): Promise<PersonalitySnapshot> {
    const state = await this.#state();
    if (this.#closed || (!force && (!state.settings.relationshipUpdate.enabled || this.#o.isUsageCapped?.()))) return this.#snapshotFrom(state);
    if (!force && !state.pendingUpdate && (state.relationshipStatus.nextRunAt === null || state.relationshipStatus.nextRunAt > this.#now())) return this.#snapshotFrom(state);
    const checkedAt = this.#now();
    try {
      if (!await this.#ready()) return this.#snapshotFrom(state);
      if (state.pendingUpdate) return this.#q.run(() => this.#commitPending(state.pendingUpdate!));
      const current = await this.#o.identityFiles.read("relationship.md");
      const input = await this.#o.collectRelationshipInput(state.sourceCursor);
      if (!Number.isFinite(input.cursor) || input.cursor < state.sourceCursor || typeof input.content !== "string") {
        throw new PersonalityError(503, "invalid_relationship_input", "协作关系更新来源无效。");
      }
      if (!await this.#ready()) return this.#settle(state.revision, { defer: true });
      if (!input.content.trim()) return this.#settle(state.revision, { result: "skipped", at: checkedAt, cursor: input.cursor });
      const decision = await this.#o.reviewRelationship({ current: current.content, updates: input.content, signal: this.#abort.signal });
      if (this.#closed) return this.snapshot();
      if (decision.defer || !await this.#ready()) return this.#settle(state.revision, { defer: true });
      if (decision.skipReason) return this.#settle(state.revision, { result: "skipped", at: checkedAt, cursor: input.cursor, error: decision.skipReason });
      if (decision.content === null || decision.content.trim() === current.content.trim()) {
        return this.#settle(state.revision, { result: "unchanged", at: checkedAt, cursor: input.cursor });
      }
      const pending: PendingRelationshipUpdate = {
        id: randomUUID(), expected: current.version, content: validateText(decision.content, "协作关系", 65_536),
        summary: validateText(decision.summary || "定期整理协作关系", "修改说明", 2_000).trim(),
        cursor: input.cursor, checkedAt, settingsRevision: state.revision,
      };
      const accepted = await this.#commit((latest) => {
        if (latest.revision !== state.revision) return false;
        latest.pendingUpdate = pending;
        return true;
      });
      return accepted ? this.#q.run(() => this.#commitPending(pending)) : this.snapshot();
    } catch (err) {
      return this.#closed ? this.snapshot() : this.#settle(state.revision, { result: "error", at: checkedAt, error: err instanceof Error ? err.message : "协作关系更新失败。" });
    }
  }
  async #commitPending(pending: PendingRelationshipUpdate): Promise<PersonalitySnapshot> {
    if (this.#closed) return this.snapshot();
    const state = await this.#state();
    if (state.pendingUpdate?.id !== pending.id) return this.snapshot();
    if (state.revision !== pending.settingsRevision) {
      await this.#commit((latest) => {
        if (latest.pendingUpdate?.id === pending.id && latest.revision !== pending.settingsRevision) latest.pendingUpdate = null;
      });
      return this.snapshot();
    }
    try {
      if (!await this.#ready()) return this.#settle(pending.settingsRevision, { defer: true, pendingId: pending.id });
      const current = await this.#o.identityFiles.read("relationship.md");
      if (!(current.content === pending.content && current.exists)) {
        if (!await this.#ready()) return this.#settle(pending.settingsRevision, { defer: true, pendingId: pending.id });
        await this.#o.identityFiles.saveRelationship({ expected: pending.expected, content: pending.content, summary: pending.summary });
      }
      return this.#settle(pending.settingsRevision, { result: "updated", at: pending.checkedAt, cursor: pending.cursor, pendingId: pending.id });
    } catch (err) {
      const isConflict = err instanceof IdentityFilesError && err.status === 409;
      return this.#settle(pending.settingsRevision, {
        result: isConflict ? "skipped" : "error", at: pending.checkedAt, pendingId: pending.id,
        error: isConflict ? "用户已修改协作关系，本次自动更新已跳过。" : err instanceof Error ? err.message : "协作关系更新失败。",
      });
    }
  }
  async #settle(revision: number, opts: {
    defer?: boolean; result?: RelationshipUpdateStatus["lastResult"]; at?: number; cursor?: number; error?: string; pendingId?: string;
  }): Promise<PersonalitySnapshot> {
    if (opts.defer && this.#closed) return this.snapshot();
    await this.#commit((state) => {
      if ((opts.defer && this.#closed) || state.revision !== revision || (opts.pendingId && state.pendingUpdate?.id !== opts.pendingId)) return;
      state.pendingUpdate = null;
      const st = state.relationshipStatus;
      const sched = state.settings.relationshipUpdate;
      if (opts.defer) {
        st.nextRunAt = sched.enabled ? this.#now() + DEFER_MS : null;
        return;
      }
      Object.assign(st, { lastCheckedAt: opts.at!, lastResult: opts.result!, ...(opts.result === "updated" ? { lastUpdatedAt: opts.at! } : {}) });
      if (opts.error) st.lastError = opts.error;
      else delete st.lastError;
      if (opts.cursor !== undefined) state.sourceCursor = opts.cursor;
      st.nextRunAt = sched.enabled ? nextRelationshipRun(this.#now(), sched) : null;
    });
    await this.#changed();
    return this.snapshot();
  }
}
