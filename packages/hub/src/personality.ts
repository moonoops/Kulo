import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type {
  SoulProposal, IdentityRead, KuloLanguage, PersonalitySettings, PersonalitySnapshot,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { plainJson, type MemoryCallerContext } from "./memory-helpers.js";
import { SOUL_FILE, isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, type KuloIdentityFiles } from "./identity-files.js";
import { PersonalityDoc, forgottenForScope, type PersonalityState, type ForgottenTermEntry } from "./personality-doc.js";
import { KuloStateDoc } from "./state.js";
import { purgeWorkspaceMemory } from "./workspace-memory-state.js";
export { PersonalityDoc, defaultPersonalitySettings, type PersonalityState, type ForgottenTermEntry } from "./personality-doc.js";

const BG = BACKGROUND_CONTEXT;
const ASCII_WORD_RE = /^[a-z0-9][a-z0-9 _.-]*[a-z0-9]$|^[a-z0-9]{2,}$/i;

export interface MemoryForgetHost {
  addForgottenTerm: (term: string, reason?: string) => Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }>;
  forgetFromPersonalDocs: (term: string, reason?: string) => Promise<{ removedLines: number }>;
  forgetFromWorkingMemory?: (term: string, reason?: string) => Promise<{ removedRecords: number }>;
  forgetFromBuiltinMemory?: (term: string) => Promise<{ removedRecords: number }>;
}
export interface MemoryForgetOutcome {
  term: string; tombstoneAdded: boolean; totalForgottenTerms: number; removedPreferenceLines: number;
  workingMemoryRemovedRecords?: number; builtinMemoryRemovedRecords?: number;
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

function filterForgottenLines(markdown: string, terms: readonly string[], hideRevoked = false) {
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
export const stripForgottenLinesFromMarkdown = (markdown: string, term: string) => filterForgottenLines(markdown, [term]);
export const stripAllForgottenTermsFromMarkdown = (markdown: string, terms: readonly ForgottenTermEntry[]) =>
  filterForgottenLines(markdown, terms.map(e => e.term));
export const filterForgottenMarkdown = (markdown: string, terms: readonly ForgottenTermEntry[]) =>
  filterForgottenLines(markdown, terms.map(e => e.term), true).content;

export async function executeMemoryForget(o: {
  term: string; reason?: string; host: MemoryForgetHost; caller: MemoryCallerContext; signal?: AbortSignal;
}): Promise<MemoryForgetOutcome> {
  if (o.caller.role !== "router") throw new Error("只有主智能体可以执行个人记忆遗忘操作。");
  const { term } = normalizeForgetTerm(o.term);
  const cleanReason = o.reason?.trim().slice(0, 200) || undefined;
  const { host } = o;
  const tombstone = await host.addForgottenTerm(term, cleanReason);
  const prefs = await host.forgetFromPersonalDocs(term, cleanReason);
  const wm = await host.forgetFromWorkingMemory?.(term, cleanReason);
  const builtin = await host.forgetFromBuiltinMemory?.(term);
  return compact({
    term: tombstone.entry.term, tombstoneAdded: tombstone.added, totalForgottenTerms: tombstone.total,
    removedPreferenceLines: prefs.removedLines,
    workingMemoryRemovedRecords: wm?.removedRecords,
    builtinMemoryRemovedRecords: builtin?.removedRecords,
  });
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
  if (!isRecord(value) || typeof value.recentWorkEnabled !== "boolean") invalid("个性设置无效。");
  // Tolerate legacy mobile clients sending `relationshipUpdate: { enabled: false, ... }`.
  if (value.relationshipUpdate !== undefined) {
    if (!isRecord(value.relationshipUpdate) || typeof value.relationshipUpdate.enabled !== "boolean") invalid("个性设置无效。");
    if (value.relationshipUpdate.enabled) invalid("旧版协作关系自动更新已停用。");
  }
  return { recentWorkEnabled: value.recentWorkEnabled };
}

type LegacyPersonalityState = PersonalityState & {
  settings: PersonalitySettings & { relationshipUpdate?: unknown };
  relationshipStatus?: unknown;
  pendingUpdate?: unknown;
  sourceCursor?: unknown;
};

function hasLegacyFields(state: LegacyPersonalityState): boolean {
  return Object.hasOwn(state.settings, "relationshipUpdate")
    || Object.hasOwn(state, "relationshipStatus")
    || Object.hasOwn(state, "pendingUpdate")
    || Object.hasOwn(state, "sourceCursor");
}

function stripLegacyFields(state: LegacyPersonalityState): void {
  if (!hasLegacyFields(state)) return;
  delete state.settings.relationshipUpdate;
  delete state.relationshipStatus;
  delete state.pendingUpdate;
  delete state.sourceCursor;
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
  #commit = <T>(fn: (state: PersonalityState, tx: Tx) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc) as unknown as PersonalityState, tx), BG);

  async #state(): Promise<PersonalityState> {
    const state = await this.#o.harness.snapshot(PersonalityDoc, BG);
    if (!state) return plainJson(PersonalityDoc.definition.initial());
    if (!hasLegacyFields(state as LegacyPersonalityState)) return plainJson(state);
    await this.#commit((s) => stripLegacyFields(s as LegacyPersonalityState));
    return plainJson((await this.#o.harness.snapshot(PersonalityDoc, BG))!);
  }
  async snapshot(): Promise<PersonalitySnapshot> {
    return this.#snapshotFrom(await this.#state());
  }
  async #snapshotFrom(state: PersonalityState): Promise<PersonalitySnapshot> {
    const proposal = state.soulProposal;
    if (proposal) {
      const canonical = await this.#o.identityFiles.read(SOUL_FILE);
      if (canonical.exists && canonical.content === proposal.content) {
        await this.#commit((latest) => {
          if (latest.soulProposal?.id === proposal.id) latest.soulProposal = null;
        });
        state = await this.#state();
      }
    }
    return { revision: state.revision, settings: { recentWorkEnabled: state.settings.recentWorkEnabled }, soulProposal: state.soulProposal };
  }
  async start(): Promise<void> {
    await this.#commit((s) => stripLegacyFields(s as LegacyPersonalityState));
  }
  async close(): Promise<void> {
    await this.#q.drain();
  }

  updateSettings(expectedRevision: number, value: unknown): Promise<PersonalitySnapshot> {
    const next = parseSettings(value);
    return this.#q.run(async () => {
      await this.#commit((state) => {
        if (expectedRevision !== state.revision) throw new PersonalityError(409, "personality_conflict", "个性设置已更新，当前草稿已保留。");
        if (state.settings.recentWorkEnabled === next.recentWorkEnabled) return;
        Object.assign(state, { settings: plainJson(next), revision: state.revision + 1 });
      });
      await this.#changed();
      return this.snapshot();
    });
  }
  readSoul(options?: { language?: KuloLanguage }): Promise<IdentityRead> {
    return this.#o.identityFiles.read(SOUL_FILE, options);
  }
  async context(projectId?: string): Promise<{ soul: string; proactivePreferences?: string; recentWorkEnabled: boolean }> {
    const [identity, proactivePrefs] = await Promise.all([
      this.readSoul(), this.#o.identityFiles.read(PROACTIVE_PREFERENCES_FILE),
    ]);
    const state = await this.#state(), terms = forgottenForScope(state, projectId, "personal");
    const filteredPrefs = isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, proactivePrefs.content)
      ? "" : filterForgottenMarkdown(proactivePrefs.content, terms);
    const cleanPrefs = isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, filteredPrefs) ? "" : filteredPrefs.trim();
    return compact({
      soul: identity.content,
      proactivePreferences: cleanPrefs || undefined,
      recentWorkEnabled: state.settings.recentWorkEnabled,
    });
  }
  async proposeSoul(content: string, summary: string): Promise<SoulProposal> {
    content = validateText(content, "SOUL.md", 65_536);
    summary = validateText(summary, "修改说明", 2_000).trim();
    if (!summary || [...summary].length > 500) invalid("修改说明不能为空且不超过 500 字。");
    const proposal: SoulProposal = { id: randomUUID(), content, summary, expected: (await this.readSoul()).version };
    await this.#commit((s) => void (s.soulProposal = proposal));
    await this.#changed();
    return proposal;
  }
  async dismissSoulProposal(id: string): Promise<PersonalitySnapshot> {
    await this.#commit((s) => {
      if (s.soulProposal && s.soulProposal.id !== id) throw new PersonalityError(409, "personality_conflict", "SOUL 修改建议已更新，请重新加载。");
      s.soulProposal = null;
    });
    await this.#changed();
    return this.snapshot();
  }

  async getForgottenTerms(projectId?: string, source?: "personal" | "relationship"): Promise<ForgottenTermEntry[]> {
    return plainJson(forgottenForScope(await this.#state(), projectId, source));
  }
  addForgottenTerm(rawTerm: string, reason?: string): Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }> {
    const { term, normalized } = normalizeForgetTerm(rawTerm), cleanReason = reason?.trim().slice(0, 200) || undefined;
    return this.#q.run(async () => {
      const outcome = await this.#commit(async (state, tx) => {
        purgeWorkspaceMemory(await tx.doc(KuloStateDoc), e => matchesForgottenTerm(e.text, term));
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
  async forgetFromPersonalDocs(term: string, reason?: string): Promise<{ removedLines: number }> {
    // The tombstone masks current and future reads, even after a user rollback or a directory change.
    await this.addForgottenTerm(term, reason);
    const prefs = await this.#o.identityFiles.read(PROACTIVE_PREFERENCES_FILE);
    return {
      removedLines: prefs.exists ? stripForgottenLinesFromMarkdown(prefs.content, term).removedLines : 0,
    };
  }
}
