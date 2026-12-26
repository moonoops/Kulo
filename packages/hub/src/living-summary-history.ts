import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, EntryRecord, Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { marksPrivateHealthTurn, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { BuiltinMemoryError, type BuiltinMemoryService } from "./builtin-memory-service.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { hasAppleHealthPrivateMarkers, type SummaryAccess, type SummaryScope } from "./living-summary.js";
import { PersonalityDoc, findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { KuloStateDoc, isOrchestratorConversation, isTicketUnfinished } from "./state.js";
import { BuiltinMemoryDoc, markSourceRevoked } from "./summary-source-doc.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";

// This is a bounded extractive summary. Neither a full-text index nor a model sees the transcript.
const RECENT_ENTRIES = 256;
const MAX_EXCERPTS = 8;
interface HistoryDeps {
  harness: Harness;
  memory: Pick<BuiltinMemoryService, "isEffectiveActive" | "isSharedEffectiveActive">;
  redact: (text: string) => string;
}
async function scopeState(tx: Tx, d: HistoryDeps, _live = false) {
  const doc = await tx.doc(BuiltinMemoryDoc);
  const builtin = d.memory.isEffectiveActive() && doc.enabled;
  if (!doc.historyFloors || !builtin) return;
  const state = await tx.doc(KuloStateDoc);
  const projects = await tx.doc(KuloProjectsDoc);
  const personality = await tx.doc(PersonalityDoc);
  const shared = d.memory.isSharedEffectiveActive();
  return { doc, state, projects, personality, shared, builtin };
}
type HistoryState = NonNullable<Awaited<ReturnType<typeof scopeState>>>;

function sourceFor(topic: P.TopicSummary | undefined, { state, projects, doc, shared }: HistoryState) {
  if (!topic || topic.draft || topic.deletedAt != null || topic.origin === "proactive") return;
  const cid = topic.conversationId, key = String(cid), projectId = topic.projectId ?? null;
  if (!Number.isSafeInteger(cid) || cid <= 0 || state.conversationToTopic?.[key] !== topic.id
    || !isOrchestratorConversation(cid, state) || (projectId != null && !shared)) return;
  let scope: string | null;
  try {
    scope = projectScope(topic, projects);
  } catch (err) {
    if (err instanceof ProjectError) return;
    throw err;
  }
  const source = doc.summarySources?.[key];
  const selected = source?.projectScope === scope && source.projectId === projectId
    && source.clearEpoch === doc.clearTargetEpoch ? source : undefined;
  return {
    topic, key, cid: cid as ConversationId, projectId, scope, selected,
    projectName: projectId ? projects.projects[projectId]?.name : undefined,
    floor: doc.historyFloors![key] ?? 0,
  };
}
type TopicSource = NonNullable<ReturnType<typeof sourceFor>>;

async function selectionVersion(tx: Tx, { doc, personality }: HistoryState, source: TopicSource) {
  const forgotten = forgottenForScope(personality, source.projectId);
  const { topic, scope, cid, floor, projectName } = source;
  const head = await tx.latestEntryId(cid);
  return createHash("sha256").update(JSON.stringify([
    topic.id, cid, topic.updatedAt, topic.title, topic.archived, scope, projectName, head, floor,
    doc.engineEpoch, doc.clearTargetEpoch, doc.summaryRevision, forgotten.length, forgotten.at(-1)?.addedAt,
  ])).digest("hex");
}

function unavailable(): never {
  throw new BuiltinMemoryError(409, "summary_source_changed", "记忆设置、话题或项目权限有变化，请重新选择话题。");
}

/** The chooser reads metadata only. Never scan history while opening settings. */
export function listSummarySources(d: HistoryDeps): Promise<P.SummaryTopicOption[]> {
  return d.harness.commit(async tx => {
    const ctx = await scopeState(tx, d) ?? unavailable();
    const options: P.SummaryTopicOption[] = [];
    const topics = Object.values(ctx.state.topics ?? {}).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const t of topics) {
      const s = sourceFor(t, ctx);
      if (!s) continue;
      options.push(compact({
        topicId: t.id, title: t.title, projectName: s.projectName, archived: !!t.archived,
        included: !!s.selected, revision: await selectionVersion(tx, ctx, s),
      }));
    }
    return options;
  }, BG);
}

function restrictedEntry(e: EntryRecord) {
  const data = asRecord(e.data);
  return !!(data?.privateContext || data?.excludeFromMemory || data?.relayRequestIds || data?.privateHealth);
}

function eligibleText(
  e: EntryRecord, s: TopicSource, ctx: HistoryState, redact: HistoryDeps["redact"],
): string | undefined {
  if (e.conversationId !== s.cid || !KuloUserEntry.is(e) || marksPrivateHealthTurn(e) || restrictedEntry(e)) return;
  if (ctx.doc.preferences?.revokedSources?.[s.cid + ":" + e.id]) return;
  const data = e.data;
  if (data?.kuloContentVersion !== 1 || typeof data.text !== "string" || !Array.isArray(data.attachments)) return;
  // Unstamped project or movable conversation entries have no trustworthy original grant.
  const originalRoot = (s.topic.master && s.topic.id === "root") || s.topic.archivedFromRoot;
  if (data.projectScope !== s.scope && !(data.projectScope === undefined && !s.scope && originalRoot)) return;
  if (typeof data.requestId === "string" && data.requestId.startsWith("kulo:")) return;
  const raw = data.text;
  if (!raw.trim() || /kulo\.ui\.action|\[KULO_|<\s*\/?\s*[\w-]+\b/i.test(raw)
    || raw.split(/\r?\n/).some(P.isInternalCoordinatorPromptText) || P.isSilentCoordinatorReplyText(raw)
    || hasAppleHealthPrivateMarkers(raw) || !isSafeMemoryText(raw) || isSuspiciousMemoryInstruction(raw)
    || P.redactSecrets(P.redactSensitiveText(redact(raw))) !== raw) return;
  const text = raw.replace(/\s+/g, " ").trim();
  return findMatchingForgottenTerm(text, forgottenForScope(ctx.personality, s.projectId)) ? undefined : text;
}

async function selectEntries(tx: Tx, s: TopicSource, ctx: HistoryState, d: HistoryDeps) {
  const page = await tx.scanEntries({
    conversationId: s.cid, minEntryId: (s.floor + 1) as EntryId, order: "descending",
  }, RECENT_ENTRIES);
  const entries = [...page.items].reverse();
  const ids: number[] = [];
  const seen = new Set<string>();
  for (const turn of transcriptPrivacyTurns(entries).reverse()) {
    if (turn.private || !isNonToolCallAssistantEntry(entries[turn.to - 1]!)
      || entries.slice(turn.from, turn.to).some(restrictedEntry)) continue;
    const entry = entries[turn.from]!;
    const text = eligibleText(entry, s, ctx, d.redact);
    if (!text || seen.has(text)) continue;
    ids.push(Number(entry.id));
    seen.add(text);
    if (ids.length === MAX_EXCERPTS) break;
  }
  return ids;
}

/** Authorize, inspect, and save immutable references in the same transaction. */
export function updateSummarySource(d: HistoryDeps, input: P.SummaryRebuildRequest): Promise<P.SummaryRebuildResult> {
  if (input.confirm !== true || (input.action !== "rebuild" && input.action !== "remove")) {
    throw new BuiltinMemoryError(400, "invalid_summary_request", "请选择话题并确认。");
  }
  return d.harness.commit(async tx => {
    const ctx = await scopeState(tx, d) ?? unavailable();
    const { state, doc } = ctx;
    const s = sourceFor(state.topics?.[input.topicId], ctx);
    if (!s || s.topic.id !== input.topicId || await selectionVersion(tx, ctx, s) !== input.expectedRevision) unavailable();
    if (input.action === "remove") {
      if (!s.selected) unavailable();
      delete doc.summarySources![s.key];
      markSourceRevoked(doc);
      doc.summaryRevision = (doc.summaryRevision ?? 0) + 1;
      return { included: false, count: 0 };
    }
    const entryIds = await selectEntries(tx, s, ctx, d);
    if (!entryIds.length) return { included: !!s.selected, count: 0 };
    doc.summarySources ??= {};
    doc.summarySources[s.key] = { projectId: s.projectId, projectScope: s.scope, clearEpoch: doc.clearTargetEpoch, entryIds };
    doc.summaryRevision = (doc.summaryRevision ?? 0) + 1;
    return { included: true, count: entryIds.length };
  }, BG);
}

function byConversation(ctx: HistoryState, cid: number) {
  const tid = ctx.state.conversationToTopic?.[String(cid)];
  return tid ? sourceFor(ctx.state.topics?.[tid], ctx) : undefined;
}

function resolveScope(ctx: HistoryState, input: SummaryScope) {
  const projectId = input.projectId ?? null;
  if (projectId !== null && !ctx.shared) return;
  let grant: string | null;
  try {
    grant = projectScope({ projectId }, ctx.projects);
  } catch (err) {
    if (err instanceof ProjectError) return;
    throw err;
  }
  // Worker conversations are never personal sources. A grant can originate from a
  // personal topic, but the resulting summary remains confined to the project.
  const ticket = input.ticketId ? ctx.state.tickets[input.ticketId] : undefined;
  if (input.ticketId && (!ticket || !projectId || ticket.projectId !== projectId
    || !isTicketUnfinished(ticket) || !matchesWorkerProjectGrant(ctx.projects, ticket))) return;
  const cid = ticket ? ticket.originConversationId : input.conversationId;
  const origin = cid == null ? undefined : byConversation(ctx, cid);
  if (cid != null && (!origin || origin.cid !== cid || (origin.scope !== grant && !(ticket && origin.scope === null)))) return;
  if (ticket?.originTopicId && ticket.originTopicId !== origin?.topic.id) return;
  return { origin, grant, projectId };
}

/** Resolve references only inside their original scope. Archive preserves the conversation ID. */
async function selectedText(tx: Tx, d: HistoryDeps, ctx: HistoryState, projectId: string | null) {
  if (!ctx.builtin) return [];
  const refs: { id: number; source: TopicSource }[] = [];
  for (const [key, source] of Object.entries(ctx.doc.summarySources ?? {})) {
    if (source.projectId !== projectId) continue;
    const s = byConversation(ctx, Number(key));
    if (!s || s.key !== key || !s.selected) continue;
    for (const id of s.selected.entryIds) refs.push({ id, source: s });
  }
  const texts = new Set<string>();
  for (const ref of refs.sort((a, b) => b.id - a.id).slice(0, MAX_EXCERPTS)) {
    const entry = await tx.entry(ref.id as EntryId);
    const text = entry && eligibleText(entry, ref.source, ctx, d.redact);
    if (text) texts.add(text);
  }
  return [...texts];
}

export function summaryAccess(d: HistoryDeps): SummaryAccess {
  return {
    migrate: load => d.harness.commit(async tx => {
      const doc = await tx.doc(BuiltinMemoryDoc);
      const personality = await tx.doc(PersonalityDoc);
      // Never infer a grant from a filename. Clear, move and deletion already remove
      // the authoritative row. A retry after commit must not overwrite newer text.
      for (const file of Object.values(doc.summaryFiles ?? {})) {
        if (file.text !== undefined || doc.unverifiedReplica) continue;
        file.text = load(file.projectId, file.fileId, doc.clearTargetEpoch, forgottenForScope(personality, file.projectId));
      }
    }, BG),
    read: (input, epoch) => d.harness.commit(async tx => {
      const ctx = await scopeState(tx, d, true);
      if (!ctx || ctx.doc.clearTargetEpoch !== epoch) return;
      const scope = resolveScope(ctx, input);
      if (!scope) return;
      const files = Object.values(ctx.doc.summaryFiles ?? {}).filter(file =>
        file.projectId === scope.projectId && file.projectScope === scope.grant
        && (file.conversationId === null || byConversation(ctx, file.conversationId)?.scope === file.originScope),
      ).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_EXCERPTS).map(({ fileId, text }) => ({ file: fileId, text }));
      const forgotten = forgottenForScope(ctx.personality, scope.projectId).map(term => ({ ...term }));
      return { files, forgotten, selected: await selectedText(tx, d, ctx, scope.projectId) };
    }, BG),
    target: (input, epoch, commit) => d.harness.commit(async tx => {
      const ctx = await scopeState(tx, d, true);
      if (!ctx || ctx.doc.clearTargetEpoch !== epoch) return;
      const scope = resolveScope(ctx, input);
      if (!scope) return;
      const { doc } = ctx, { origin, grant, projectId } = scope;
      let userText: string | undefined;
      if (input.inputEntryIds !== undefined) {
        if (!origin || !doc.autoSummaryFloors) return;
        // A retry or replay can carry old prompt text. Trust only fresh user entries
        // bound to this conversation and grant. Never summarize model-facing wrappers.
        const floor = Math.max(origin.floor, doc.autoSummaryFloors[origin.key] ?? 0);
        const texts: string[] = [];
        for (const id of input.inputEntryIds.slice(-MAX_EXCERPTS)) {
          if (!Number.isSafeInteger(id) || id <= floor) continue;
          const e = await tx.entry(id as EntryId);
          const text = e && eligibleText(e, origin, ctx, d.redact);
          if (text) texts.push(text);
        }
        if (!texts.length) return;
        userText = texts.join("\n");
      }
      const key = JSON.stringify([projectId, origin?.cid ?? null]);
      const prior = doc.summaryFiles?.[key];
      const originScope = origin?.scope ?? null;
      const current = prior?.projectScope === grant && prior.originScope === originScope ? prior.fileId : undefined;
      if (commit) {
        if (current !== commit.file || !prior || userText !== commit.userText) return;
        if (commit.text && findMatchingForgottenTerm(commit.text, forgottenForScope(ctx.personality, projectId))) return;
        if (commit.text !== undefined) prior.text = commit.text;
        prior.updatedAt = Date.now();
        return { file: current, userText };
      }
      if (current !== undefined) return { file: current, text: prior?.text, userText };
      // Even a root topic gets a unique identity after a move or grant change.
      const file = randomUUID();
      doc.summaryFiles ??= {};
      doc.summaryFiles[key] = {
        conversationId: origin?.cid ?? null, projectId, projectScope: grant, originScope, fileId: file, updatedAt: Date.now(),
      };
      return { file, userText };
    }, BG),
  };
}
