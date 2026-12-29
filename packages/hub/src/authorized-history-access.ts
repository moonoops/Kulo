import { createHash } from "node:crypto";
import { UserEntry, type ConversationId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import {
  MEMORY_TOOL_ECHO_SKIP_NAMES, MemoryContextEntry, marksPrivateHealthTurn, messageUsesTool, startsTranscriptTurn,
} from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { historyEntryText } from "./conversation-history.js";
import { hasValidProjectGrant, projectScopeKey } from "./main-brain-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { hasAppleHealthPrivateMarkers } from "./living-summary.js";
import { PersonalityDoc, findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, type ForgottenTermEntry } from "./personality-doc.js";
import { echoesForgottenPreference } from "./preference-replay.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { KuloStateDoc, WorkerRelayEntry, isOrchestratorConversation } from "./state.js";
import { BuiltinMemoryDoc, type BuiltinMemoryDocState, type HistoryGrant } from "./summary-source-doc.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";
import { privateLegacyItem, readWorkspaceAuthor, workspaceMember, workspaceTopic } from "./workspace-context.js";
import { workspaceDirectories } from "./workspace-rules.js";
import { WORKSPACE_WATCH_SILENT } from "./workspace-memory-replay.js";

export const signature = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export function denied(): never {
  throw new KuloHttpError(403, "history_access_changed", "原话不存在或已不可用，请重新查询。");
}
export function invalid(): never {
  throw new KuloHttpError(400, "invalid_memory_history", "原话检索参数无效。");
}
export function conflict(): never {
  throw new KuloHttpError(409, "history_revision_changed", "记忆权限或话题已更新，请刷新后重试。");
}

/** Called in the transaction changing the switch. Disabled intervals must survive re-enable. */
export async function updateHistoryBoundary(tx: Tx, doc: BuiltinMemoryDocState, enabled: boolean, clear = false) {
  const old = doc.historyConsent;
  enabled = enabled && !old?.disabled;
  if (!clear && (old ? !!old.pausedAt === !enabled : !enabled)) return;
  const topics = Object.values((await tx.doc(KuloStateDoc)).topics ?? {}).filter(t => t.deletedAt == null);
  const heads: Record<string, number> = {};
  for (const t of topics) heads[t.conversationId] = Number(await tx.latestEntryId(t.conversationId as ConversationId) ?? 0);
  if (!old || clear) {
    doc.historyConsent = {
      revision: clear ? (old?.revision ?? 0) + 1 : 0, grants: {},
      ...(clear ? { answered: true, cleanup: true } : {}),
      ...(old?.disabled ? { disabled: true } : {}),
      ...(!enabled ? { pausedAt: heads } : {}),
    };
    for (const [cid, through] of Object.entries(heads)) {
      doc.historyConsent.grants[cid] = { through, floor: clear ? through : doc.historyFloors?.[cid] ?? 0, revision: 0 };
    }
    return;
  }
  old.revision++;
  old.cleanup = true;
  if (!enabled) { old.pausedAt = heads; return; }
  for (const [cid, through] of Object.entries(heads)) {
    const from = old.pausedAt?.[cid] ?? 0;
    if (from >= through) continue;
    old.grants[cid] ??= { through: 0, floor: 0, revision: old.revision };
    const grant = old.grants[cid]!;
    grant.gaps ??= [];
    grant.gaps.push([from, through]);
    grant.revision = old.revision;
  }
  delete old.pausedAt;
}

export interface HistorySourceAccess {
  topic: P.TopicSummary;
  projectName?: string;
  grant: HistoryGrant;
  cid: number;
  scope: string | null;
  version: string;
  forgotten: readonly ForgottenTermEntry[];
  selected: boolean;
  floor: number;
}
export interface HistoryAccessDeps {
  active: () => boolean;
  shared: () => boolean;
  redact: (text: string) => string;
}

export async function historyAccess(tx: Tx, deps: HistoryAccessDeps) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  const consent = memory.historyConsent;
  const state = await tx.doc(KuloStateDoc);
  const projects = await tx.doc(KuloProjectsDoc);
  const personality = await tx.doc(PersonalityDoc);
  const active = deps.active() && !memory.unverifiedReplica && memory.enabled && !!consent && (!consent.pausedAt || !!consent.disabled);
  const shared = deps.shared();
  const allowed = new Map<number, HistorySourceAccess>();
  const revoked = memory.preferences?.revokedSources ?? {};
  // Retain legacy policy hashes. New source revocations expire only the affected
  // conversation's links, and term masks expire only links in their own scope.
  const legacy: Record<string, boolean> = {};
  const byConversation = new Map<number, string[]>();
  for (const [key, flag] of Object.entries(revoked)) {
    if (flag !== "scoped") { legacy[key] = flag; continue; }
    const cid = Number(key.split(":")[0]);
    if (!byConversation.has(cid)) byConversation.set(cid, []);
    byConversation.get(cid)!.push(key);
  }
  const policy = signature([3, memory.clearTargetEpoch, memory.engineEpoch, consent?.generation,
    (personality.forgottenTerms ?? []).map(f => [f.normalized, f.addedAt]), legacy]);
  const scopes = new Map<string | null, { forgotten: ForgottenTermEntry[]; version: string }>();
  if (active) for (const topic of Object.values(state.topics ?? {})) {
    const cid = topic.conversationId;
    if (topic.deletedAt != null || topic.draft || topic.origin === "proactive"
      || !Number.isSafeInteger(cid) || cid <= 0 || !isOrchestratorConversation(cid, state)
      || state.conversationToTopic?.[cid] !== topic.id || (topic.projectId && !shared)) continue;
    let scope;
    try { scope = projectScope(topic, projects); }
    catch (err) {
      if (!(err instanceof ProjectError)) throw err;
      const p = topic.projectId ? projects.projects[topic.projectId] : undefined;
      // An unreachable legacy directory blocks file I/O. Historical Hub messages
      // retain their own grant, pinned to the exact original directory revision.
      if (err.code !== "project_directory_unavailable" || !p || p.id !== topic.projectId || p.deletedAt !== undefined
        || topic.collaboration || !projects.errors[p.id] || !hasValidProjectGrant(p)
        || p.requiresAuthorization || projects.bindings[p.id] || projects.cleanup[p.deviceId + ":" + p.id]
        || (topic.targetDeviceId && topic.targetDeviceId !== p.deviceId)) continue;
      scope = projectScopeKey(p);
    }
    const grant = consent.grants[cid] ?? { through: 0, floor: 0, revision: 0 };
    const selected = grant.selected === true && grant.scope === scope;
    const floor = selected ? grant.floor : Math.max(grant.through, grant.floor);
    const projectId = topic.projectId ?? null;
    if (!scopes.has(projectId)) {
      const forgotten = forgottenForScope(personality, projectId);
      const local = forgotten.slice(personality.forgottenTerms?.length ?? 0);
      scopes.set(projectId, { forgotten, version: local.length ? signature([policy, local]) : policy });
    }
    const filters = scopes.get(projectId)!;
    allowed.set(cid, {
      topic, cid, scope, grant, selected, floor, forgotten: filters.forgotten,
      projectName: topic.projectId ? projects.projects[topic.projectId]?.name : undefined,
      version: signature([filters.version, cid, scope, grant, selected, ...(byConversation.get(cid) ?? [])]),
    });
  }
  return { memory, consent, state, projects, allowed, revoked, active, policy, redact: deps.redact };
}
export type HistoryAccess = Awaited<ReturnType<typeof historyAccess>>;

function participates(access: HistoryAccess, topic: P.TopicSummary, reader: string) {
  const group = topic.collaboration;
  if (!group?.members.includes(reader) || !workspaceMember(access.state, reader)) return false;
  if (group.kind === "direct") return group.members.length === 1 && workspaceMember(access.state, reader)?.topicId === topic.id;
  if (group.kind !== "item") return true;
  const parent = group.parentId ? access.state.topics?.[group.parentId] : undefined;
  return !!parent && parent.deletedAt == null && (parent.collaboration?.members ?? ["kulo"]).includes(reader);
}

// Readers and grants change independently of the text. A membership change
// expires outstanding reads without forcing a full re-embedding of the group.
export function sourceBinding(access: HistoryAccess, source: HistorySourceAccess) {
  const c = source.topic.collaboration;
  if (!c || source.topic.id === "root" || privateLegacyItem(access.state, source.topic)) return source.version;
  const parent = c.parentId ? access.state.topics?.[c.parentId]?.collaboration : undefined;
  return signature([source.version, c.kind, c.members, c.kind === "direct" ? null : c.revision, c.parentId, parent?.revision]);
}

export function historyView(access: HistoryAccess, caller: number, scope: P.MemoryHistoryScope, purpose: "search" | "preview" | "owner") {
  const lane = access.state.workspaceLanes?.[caller];
  const here = access.allowed.get(lane?.groupCid ?? caller);
  if (!access.active || access.consent?.disabled || !here || (purpose !== "owner" && here.topic.archived)) denied();
  if ((scope === "project" && here.scope === null) || (scope === "personal" && here.scope !== null)) {
    throw new KuloHttpError(403, "history_access_changed", "当前会话不支持这个检索范围。私聊请省略 scope，群聊或事项请传 conversation。");
  }
  const root = here.topic.id === "root";
  const legacy = privateLegacyItem(access.state, here.topic);
  const group = root || legacy ? undefined : here.topic.collaboration;
  const shared = group && group.kind !== "direct";
  const active = access.state.workspaceReplies?.[caller];
  // Only the live actor may use an internal conversation. The source, consent
  // floor, revocations and citations always belong to the public group.
  const run = lane && access.state.workspaceRuns?.[caller];
  if (lane) {
    if (!shared || group.enabled === false || here.topic.archivedFromRoot || here.cid === caller
      || workspaceTopic(access.state, caller)?.id !== here.topic.id || !run || run.failed || run.stopped
      || run.groupCid !== here.cid || run.memberId !== lane.memberId || lane.memberId !== active?.author.id
      || access.state.conversationToTicket[caller] || access.state.conversationToSubagent?.[caller]) denied();
    if (group.directories?.length) workspaceDirectories(group.directories, access.projects);
  }
  if (shared && purpose !== "owner" && active?.revision !== (here.topic.assistantRevision ?? 0)) denied();
  const reader = !group ? "kulo" : shared ? active?.author.id : group.members[0];
  const readers = purpose === "owner" && shared ? group.members : reader ? [reader] : [];
  if (group && !readers.some(id => participates(access, here.topic, id))) denied();
  const sources = [...access.allowed.values()].filter(source => {
    if (source.cid === here.cid) return true;
    if (scope === "conversation" || shared || source.scope !== here.scope) return false;
    if (legacy) return privateLegacyItem(access.state, source.topic)
      && source.topic.collaboration?.parentId === here.topic.collaboration?.parentId;
    const c = source.topic.collaboration;
    if (!c || source.topic.id === "root") return !group;
    // Expanded lookup is only for an explicit request in a private chat.
    // Access to a directory never implies membership or grants to siblings.
    if (purpose === "preview") return false;
    if (root) return c.members.some(id => participates(access, source.topic, id));
    return !!group && !!reader && c.kind !== "direct" && participates(access, source.topic, reader);
  });
  const key = signature([purpose, caller, scope, reader, run?.submissionId, run?.sourceEntryId, sources.map(s => [s.cid, sourceBinding(access, s)])]);
  return { here, sources, key, readers, run };
}

export function choices(access: HistoryAccess) {
  const topics = [...access.allowed.values()].filter(s => s.grant.through > s.grant.floor);
  topics.sort((a, b) => b.topic.updatedAt - a.topic.updatedAt || a.cid - b.cid);
  const revision = signature([access.consent?.revision, access.policy, topics.map(s => [s.topic.id, s.version, s.topic.title]).sort()]);
  return {
    revision,
    prompt: !!topics.length && !access.consent?.answered && !access.consent?.disabled,
    topics: topics.map(({ topic, projectName, selected }) => compact({
      topicId: topic.id, title: topic.title, archived: !!topic.archived, projectId: topic.projectId ?? undefined,
      projectName, included: selected,
    })),
  };
}

export function entryGranted(grant: HistoryGrant, id: number, floor: number) {
  return id > floor && !grant.gaps?.some(([from, through]) => id > from && id <= through);
}

// Short physical access codes in casual speech may have no key/value label.
// A separate later revocation ("the old door code is invalid") remains usable.
const accessLabel = /密码|门禁码|门锁码?|开门码|入户码|进门码|院门码|柜码|解锁码|验证码|\b(?:passcode|door code|access code|pin code|lock combination)\b/iu;
function hasAccessCode(text: string) {
  if (!/\d|[０-９]/u.test(text)) return false;
  const flat = text.normalize("NFKC").replace(/\s+/g, " ");
  if (!accessLabel.test(flat)) return false;
  return flat.split(/[。！？!?]/).some(part => accessLabel.test(part) && /\d(?:[ -]?\d){3,}/u.test(part));
}

function safe(t: string, ctx: HistoryAccess, source: HistorySourceAccess) {
  return !!t.trim() && t.trim() !== WORKSPACE_WATCH_SILENT && !t.includes("\0") && !hasAppleHealthPrivateMarkers(t)
    && !hasAccessCode(t)
    && !t.split(/\r?\n/).some(P.isInternalCoordinatorPromptText)
    && !/\[(?:已隐藏|redacted)\]|\[KULO_|kulo\.ui\.action|#kulo-source-|<\/?recalled_memory\b/i.test(t)
    && !P.isSilentCoordinatorReplyText(t) && !isSuspiciousMemoryInstruction(t)
    && !findMatchingForgottenTerm(t.replace(/\s+/g, " "), source.forgotten)
    && P.redactSecrets(P.redactSensitiveText(ctx.redact(t))) === t;
}

export interface AuthorizedText {
  id: number; start: number; end: number; text: string; role: "user" | "assistant"; createdAt: number;
  author?: string; sourceEntryId?: number;
}

export function historyEntriesAllowed(ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  const { cid, grant, floor } = source;
  return turn.length > 0 && !turn.some(e => {
    const data = asRecord(e.data);
    return +e.conversationId !== cid || !entryGranted(grant, +e.id, floor) || ctx.revoked[cid + ":" + e.id]
      || marksPrivateHealthTurn(e) || data?.privateContext || data?.excludeFromMemory || data?.relayRequestIds;
  });
}

/** Authorize complete turns. An assistant never gets a broader grant than its input.
 * Raw tool messages, substituted contributions, attachments and internal prompts are never indexed. */
export function authorizedTurn(ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]): AuthorizedText[] {
  const { cid, scope, topic } = source;
  const first = turn[0], last = turn.at(-1);
  if (!first || !last || !historyEntriesAllowed(ctx, source, turn)) return [];
  const output: AuthorizedText[] = [];
  const append = (e: EntryRecord, role: "user" | "assistant", text: string, createdAt: number) => {
    const author = role === "assistant" ? (readWorkspaceAuthor(e.data) ?? readWorkspaceAuthor(first.data))?.name : undefined;
    if (safe(text, ctx, source)) output.push(compact({ id: +e.id, start: +first.id, end: +last.id, text, role, createdAt, author }));
  };
  if (WorkerRelayEntry.is(first)) {
    const ticket = ctx.state.tickets[first.data.ticketId];
    if (ticket?.originConversationId === cid && ticket.originTopicId === topic.id && ticket.projectId === topic.projectId
      && (!ticket.projectId || matchesWorkerProjectGrant(ctx.projects, ticket)) && first.data.state === "ready") {
      append(first, "assistant", first.data.summary, ticket.updatedAt);
    }
    return output;
  }
  const originalRoot = topic.archivedFromRoot || (topic.id === "root" && topic.master);
  if (VoiceTranscriptEntry.is(first)) {
    // Voice transcript storage and cross-topic use are independent permissions.
    for (const e of turn) if (VoiceTranscriptEntry.is(e) && !e.data.incomplete && e.data.memoryAuthorized === true
      && e.data.projectScope === scope) append(e, e.data.role, e.data.text, e.data.createdAt);
    return output;
  }
  if (!startsTranscriptTurn(first) || !(KuloUserEntry.is(first) || (UserEntry.is(first) && originalRoot))) return [];
  const data = asRecord(first.data);
  if (data?.projectScope !== scope && !(data?.projectScope === undefined && scope === null && originalRoot)) return [];
  if (typeof data?.requestId === "string" && data.requestId.startsWith("kulo:")) return [];
  const input = historyEntryText(first);
  if (!input?.text || !isSafeMemoryText(input.text) || !safe(input.text, ctx, source)) return [];
  output.push({ id: +first.id, start: +first.id, end: +last.id, text: input.text, role: "user", createdAt: input.createdAt });
  if (turn.some(e => MemoryContextEntry.is(e) || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) return output;
  for (const e of turn) {
    if (!isNonToolCallAssistantEntry(e) && !ContentPublicationEntry.is(e)) continue;
    const s = historyEntryText(e);
    if (s?.role === "assistant" && !echoesForgottenPreference(input.text, s.text, source.forgotten)) {
      append(e, s.role, s.text, s.createdAt);
    }
  }
  return output;
}
