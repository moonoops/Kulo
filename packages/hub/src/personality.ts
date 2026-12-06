import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry, UserEntry, defineDoc,
  type ConversationId, type Cursor, type EntryId, type Harness, type JsonObject,
} from "@earendil-works/pi-durable";
import type {
  IdentityProposal, IdentityRead, IdentitySaved, IdentityVersion, KuloLanguage, PersonalitySettings,
  PersonalitySnapshot, RelationshipRollbackRequest, RelationshipUpdateSettings,
  RelationshipUpdateStatus, RelationshipWriteRequest,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { isSafeMemoryText } from "./hindsight.js";
import { entryTimestamp, extractDisplayMessages } from "./hub-display-projection.js";
import { IDENTITY_AGREEMENT_FILE, IdentityFilesError, KuloIdentityFiles } from "./identity-files.js";
import {
  MAX_FORGOTTEN_TERMS, normalizeForgetTerm, stripForgottenLinesFromMarkdown, type ForgottenTermEntry,
} from "./memory-forget.js";
import { KuloStateDoc, WorkerRelayEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

const BG = BACKGROUND_CONTEXT, DAY_MS = 86_400_000, DEFER_MS = 900_000;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const defaultPersonalitySettings = (): PersonalitySettings => ({
  relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true,
});
export const nextRelationshipRun = (after: number, schedule: RelationshipUpdateSettings): number =>
  after + schedule.intervalDays * DAY_MS;
const hasLegacySchedule = (s: unknown): boolean => isRecord(s) && (Object.hasOwn(s, "time") || Object.hasOwn(s, "timeZone"));

interface PendingRelationshipUpdate {
  id: string; expected: IdentityVersion; content: string; summary: string;
  cursor: number; checkedAt: number; settingsRevision: number;
}
export interface PersonalityState {
  revision: number; settings: PersonalitySettings; relationshipStatus: RelationshipUpdateStatus;
  sourceCursor: number; identityProposal: IdentityProposal | null;
  pendingUpdate: PendingRelationshipUpdate | null; forgottenTerms?: ForgottenTermEntry[];
}
export const PersonalityDoc = defineDoc<PersonalityState & JsonObject>({
  kind: "kulo.personality", version: 1, scope: "session",
  initial: () => ({
    revision: 1, settings: defaultPersonalitySettings(),
    relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" as const },
    sourceCursor: 0, identityProposal: null, pendingUpdate: null, forgottenTerms: [],
  }) as unknown as PersonalityState & JsonObject,
  checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 16,
});

export const RelationshipReviewsDoc = defineDoc<{ conversationIds: number[] } & JsonObject>({
  kind: "kulo.relationship-reviews", version: 1, scope: "session",
  initial: () => ({ conversationIds: [] }), checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 16,
});
export interface RelationshipEvidenceProgress { cursor: number; entries: Record<string, number>; reports: Record<string, string> }
export const RelationshipEvidenceDoc = defineDoc<(RelationshipEvidenceProgress & { pending: RelationshipEvidenceProgress | null }) & JsonObject>({
  kind: "kulo.relationship-evidence", version: 1, scope: "session",
  initial: () => ({ cursor: 0, entries: {}, reports: {}, pending: null }), checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 16,
});

const isActiveTopic = (t: { deletedAt?: number; archived?: boolean; archivedFromRoot?: boolean } | undefined) =>
  Boolean(t && !t.deletedAt && (!t.archived || t.archivedFromRoot));

export async function collectRelationshipInput(harness: Harness, since: number): Promise<{ cursor: number; content: string }> {
  const progress = await harness.commit(async (tx) => {
    const doc = await tx.doc(RelationshipEvidenceDoc);
    if (doc.pending?.cursor === since) {
      doc.cursor = since; doc.entries = doc.pending.entries; doc.reports = doc.pending.reports; doc.pending = null;
    }
    if (doc.cursor !== since) throw new Error("协作关系的来源进度不一致，请重新检查。");
    return { cursor: doc.cursor, entries: { ...doc.entries }, reports: { ...doc.reports } };
  }, BG);

  const state = await harness.snapshot(KuloStateDoc, BG);
  const candidates: Array<{ at: number; text: string; conversationId?: string; entryId?: number; ticketId?: string; reportKey?: string }> = [];

  for (const topic of Object.values(state?.topics ?? {}).filter(isActiveTopic)) {
    const conv = await harness.conversation(topic.conversationId as ConversationId, BG);
    if (!conv) continue;
    const cid = String(topic.conversationId);
    let cursor: Cursor | undefined, scanned = 0;
    do {
      const page = await conv.entries({ minEntryId: ((progress.entries[cid] ?? 0) + 1) as EntryId, order: "ascending" }, 100, cursor, BG);
      for (const entry of page.items) {
        const relevant = UserEntry.is(entry) || KuloUserEntry.is(entry) || AssistantEntry.is(entry) || WorkerRelayEntry.is(entry);
        const ev = VoiceTranscriptEntry.is(entry) ? [{ role: entry.data.role, text: entry.data.text }] : relevant ? extractDisplayMessages([entry]) : [];
        const at = entryTimestamp(entry) ?? 0;
        const text = ev
          .filter((m) => ["user", "assistant", "relay"].includes(m.role) && m.text.trim() && isSafeMemoryText(m.text))
          .map((m) => `[${topic.title} / ${m.role}${at ? ` / ${new Date(at).toISOString()}` : ""}]\n${m.text.slice(0, 2500)}`)
          .join("\n\n");
        candidates.push({ at, conversationId: cid, entryId: Number(entry.id), text });
      }
      scanned += page.items.length; cursor = page.next;
    } while (cursor && scanned < 2000);
  }

  for (const ticket of Object.values(state?.tickets ?? {})) {
    const report = ticket.latestReport, topic = ticket.originTopicId ? state?.topics?.[ticket.originTopicId] : undefined;
    if (!report || (topic && !isActiveTopic(topic))) continue;
    const reportKey = createHash("sha256").update(JSON.stringify([report.at, report.state, report.summary])).digest("hex");
    if (progress.reports[ticket.id] === reportKey) continue;
    candidates.push({
      at: report.at, ticketId: ticket.id, reportKey,
      text: isSafeMemoryText(report.summary) ? `[任务 ${ticket.title} / ${report.state}]\n${report.summary.slice(0, 1200)}` : "",
    });
  }

  candidates.sort((a, b) => (a.conversationId ?? `~${a.ticketId}`).localeCompare(b.conversationId ?? `~${b.ticketId}`) || (a.entryId ?? 0) - (b.entryId ?? 0));
  const selected: string[] = [];
  let size = 0;
  for (const c of candidates) {
    if (size + c.text.length > 48_000 && selected.length) break;
    if (c.conversationId && c.entryId !== undefined) progress.entries[c.conversationId] = c.entryId;
    if (c.ticketId && c.reportKey) progress.reports[c.ticketId] = c.reportKey;
    if (c.text) { selected.push(c.text); size += c.text.length; }
  }
  const nextCursor = Math.max(Date.now(), since + 1);
  await harness.commit(async (tx) => {
    (await tx.doc(RelationshipEvidenceDoc)).pending = { cursor: nextCursor, entries: progress.entries, reports: progress.reports };
  }, BG);
  return { cursor: nextCursor, content: selected.join("\n\n") };
}

export class PersonalityError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "PersonalityError"; }
}
function invalid(msg: string): never { throw new PersonalityError(400, "invalid_personality", msg); }

function validateText(value: unknown, label: string, byteLimit: number): string {
  if (typeof value !== "string" || value.includes("\0")
    || Buffer.from(value, "utf8").toString("utf8") !== value || Buffer.byteLength(value, "utf8") > byteLimit) {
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

export interface KuloPersonalityOptions {
  harness: Harness;
  identityFiles: KuloIdentityFiles;
  now?: () => number;
  canReviewRelationship?: () => Promise<boolean>;
  isUsageCapped?: () => boolean;
  collectRelationshipInput: (since: number) => Promise<{ cursor: number; content: string }>;
  reviewRelationship: (input: {
    current: string; updates: string; signal: AbortSignal;
  }) => Promise<{ content: string | null; summary?: string; defer?: boolean; skipReason?: string }>;
  onChanged?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
}

export class KuloPersonality {
  readonly #o: KuloPersonalityOptions;
  readonly #abort = new AbortController();
  readonly #q = new SerialQueue();
  #timer: ReturnType<typeof setInterval> | undefined;
  #active: Promise<PersonalitySnapshot> | undefined;
  #closed = false;

  constructor(options: KuloPersonalityOptions) { this.#o = options; }

  #now = () => this.#o.now?.() ?? Date.now();
  #changed = async () => { await this.#o.onChanged?.(); };
  #ready = async () => !this.#closed && (await this.#o.canReviewRelationship?.() ?? true) && !this.#closed;
  #commit = <T>(fn: (state: PersonalityState) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc) as unknown as PersonalityState), BG);

  async #state(): Promise<PersonalityState> {
    const state = await this.#o.harness.snapshot(PersonalityDoc, BG);
    if (!state) return clone(PersonalityDoc.definition.initial());
    if (hasLegacySchedule(state.settings.relationshipUpdate)) {
      await this.#commit((cur) => {
        if (!hasLegacySchedule(cur.settings.relationshipUpdate)) return;
        const prevRev = cur.revision, next = parseSettings(cur.settings), st = cur.relationshipStatus;
        cur.settings = next; cur.revision++;
        if (cur.pendingUpdate?.settingsRevision === prevRev) cur.pendingUpdate.settingsRevision = cur.revision;
        st.nextRunAt = !next.relationshipUpdate.enabled ? null
          : st.lastCheckedAt !== null ? nextRelationshipRun(st.lastCheckedAt, next.relationshipUpdate)
          : st.nextRunAt !== null && st.nextRunAt <= this.#now() ? st.nextRunAt
          : nextRelationshipRun(this.#now(), next.relationshipUpdate);
      });
      return clone((await this.#o.harness.snapshot(PersonalityDoc, BG))!);
    }
    return clone(state);
  }

  snapshot = async (): Promise<PersonalitySnapshot> => this.#snapshotFrom(await this.#state());

  async #snapshotFrom(state: PersonalityState): Promise<PersonalitySnapshot> {
    const proposal = state.identityProposal;
    if (proposal) {
      const canonical = await this.#o.identityFiles.read(IDENTITY_AGREEMENT_FILE);
      if (canonical.exists && canonical.content === proposal.content) {
        await this.#commit((latest) => { if (latest.identityProposal?.id === proposal.id) latest.identityProposal = null; });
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
      }).catch((err) => {
        if (this.#o.onError) this.#o.onError(err);
        else console.error("Kulo 协作关系更新未完成。", err);
      });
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

  async updateSettings(expectedRevision: number, value: unknown): Promise<PersonalitySnapshot> {
    const next = parseSettings(value);
    return this.#q.run(async () => {
      await this.#commit((state) => {
        if (expectedRevision !== state.revision) throw new PersonalityError(409, "personality_conflict", "个性设置已更新，当前草稿已保留。");
        if (JSON.stringify(state.settings) === JSON.stringify(next)) return;
        const schedChanged = JSON.stringify(state.settings.relationshipUpdate) !== JSON.stringify(next.relationshipUpdate);
        state.settings = clone(next); state.revision++; state.pendingUpdate = null;
        if (schedChanged) state.relationshipStatus.nextRunAt = next.relationshipUpdate.enabled ? nextRelationshipRun(this.#now(), next.relationshipUpdate) : null;
      });
      await this.#changed();
      return this.snapshot();
    });
  }

  readIdentity = (options?: { language?: KuloLanguage }): Promise<IdentityRead> =>
    this.#o.identityFiles.read(IDENTITY_AGREEMENT_FILE, options);

  async context(): Promise<{ identityAgreement: string; relationship: string; recentWorkEnabled: boolean }> {
    const [identity, relationship, state] = await Promise.all([this.readIdentity(), this.#o.identityFiles.read("relationship.md"), this.#state()]);
    return { identityAgreement: identity.content, relationship: relationship.content, recentWorkEnabled: state.settings.recentWorkEnabled };
  }

  async proposeIdentity(content: string, summary: string): Promise<IdentityProposal> {
    content = validateText(content, "身份约定", 65_536);
    summary = validateText(summary, "修改说明", 2_000).trim();
    if (!summary || [...summary].length > 500) invalid("修改说明不能为空且不超过 500 字。");
    const proposal: IdentityProposal = { id: randomUUID(), content, summary, expected: (await this.readIdentity()).version };
    await this.#commit((s) => { s.identityProposal = proposal; });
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

  #mutateRelationship = (op: () => Promise<IdentitySaved>): Promise<IdentitySaved> =>
    this.#q.run(async () => {
      const saved = await op();
      if (!saved.unchanged) await this.#commit((s) => { s.relationshipStatus.lastUpdatedAt = this.#now(); });
      await this.#changed();
      return saved;
    });

  saveRelationship = (request: RelationshipWriteRequest) => this.#mutateRelationship(() => this.#o.identityFiles.saveRelationship(request));
  rollbackRelationship = (request: RelationshipRollbackRequest) => this.#mutateRelationship(() => this.#o.identityFiles.rollbackRelationship(request));
  getForgottenTerms = async (): Promise<ForgottenTermEntry[]> => clone((await this.#state()).forgottenTerms ?? []);

  async addForgottenTerm(rawTerm: string, reason?: string): Promise<{ added: boolean; entry: ForgottenTermEntry; total: number }> {
    const { term, normalized } = normalizeForgetTerm(rawTerm), cleanReason = reason?.trim().slice(0, 200) || undefined;
    return this.#q.run(async () => {
      const outcome = await this.#commit((state) => {
        const list = [...(state.forgottenTerms ?? [])];
        const existing = list.find((item) => item.normalized === normalized);
        if (existing) return { added: false, entry: clone(existing), total: list.length };
        const entry: ForgottenTermEntry = { term, normalized, ...(cleanReason ? { reason: cleanReason } : {}), addedAt: this.#now() };
        state.forgottenTerms = [...list, entry].slice(-MAX_FORGOTTEN_TERMS);
        return { added: true, entry: clone(entry), total: state.forgottenTerms.length };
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
    return (this.#active ??= this.#check(options.force === true).finally(() => { this.#active = undefined; }));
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
        latest.pendingUpdate = pending; return true;
      });
      return accepted ? this.#q.run(() => this.#commitPending(pending)) : this.snapshot();
    } catch (err) {
      if (this.#closed) return this.snapshot();
      return this.#settle(state.revision, { result: "error", at: checkedAt, error: err instanceof Error ? err.message : "协作关系更新失败。" });
    }
  }

  async #commitPending(pending: PendingRelationshipUpdate): Promise<PersonalitySnapshot> {
    if (this.#closed) return this.snapshot();
    const state = await this.#state();
    if (state.pendingUpdate?.id !== pending.id) return this.snapshot();
    if (state.revision !== pending.settingsRevision) {
      await this.#commit((latest) => { if (latest.pendingUpdate?.id === pending.id && latest.revision !== pending.settingsRevision) latest.pendingUpdate = null; });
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
      const st = state.relationshipStatus, sched = state.settings.relationshipUpdate;
      if (opts.defer) { st.nextRunAt = sched.enabled ? this.#now() + DEFER_MS : null; return; }
      st.lastCheckedAt = opts.at!; st.lastResult = opts.result!;
      if (opts.error) st.lastError = opts.error; else delete st.lastError;
      if (opts.result === "updated") st.lastUpdatedAt = opts.at!;
      if (opts.cursor !== undefined) state.sourceCursor = opts.cursor;
      st.nextRunAt = sched.enabled ? nextRelationshipRun(this.#now(), sched) : null;
    });
    await this.#changed();
    return this.snapshot();
  }
}
