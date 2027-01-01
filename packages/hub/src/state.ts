import path from "node:path";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { kset, safeInt, vals } from "./capability-helpers.js";
import { compact, isRecord } from "./core/validation.js";
import { RecoveryInput } from "./run-failure-entry.js";
import { cloneDurable as clone, hasPendingWorkspaceApply as hasApply } from "./ticket-card-view.js";

export { hasPendingWorkspaceApply, listSortedTicketCards, toTicketCardView } from "./ticket-card-view.js";

type Rec<V = string> = Record<string, V>;
type T = P.TicketRecord;
type S = KuloDurableState;
type RS = Readonly<S>;
type RT = Readonly<T>;
type E = D.EntryRecord;
export type ProcessedCommandEntry = { ticketId: string; action: string; at: number };
export type TopicTitleJob = {
  status: "pending" | "done" | "failed" | "cancelled"; fallbackTitle: string; userText: string; attachmentNames: string[];
  localOnly?: true; assistantText?: string; conversationId?: number; retryCount?: number;
  failure?: { code: "thinking_configuration" | "provider_error" | "invalid_response" | "generation_error"; message: string };
};
export type WorkspaceReplyEffort = Pick<P.WorkspaceAuthor, "id" | "thinkingLevelOverride" | "thinkingLevelLabel"> & { thinkingLevel: P.ThinkingEffort };
export type WorkspacePassage = { id: number; offset: number; length: number; preview?: true };
export type KuloDurableState = {
  workspaceMemory?: import("./workspace-memory-state.js").WorkspaceMemoryState;
  workspaceAssignments?: import("./workspace-assignment.js").WorkspaceAssignmentState;
  workspaceAgents?: Rec<P.WorkspaceAgent>;
  workspaceModelsMigrated?: true;
  workspacePreferences?: P.WorkspacePreferences;
  workspaceLanes?: Rec<import("./workspace-run-state.js").WorkspaceLane>;
  workspaceRuns?: Rec<import("./workspace-run-state.js").WorkspaceRun>;
  workspaceWatches?: import("./workspace-watch.js").WorkspaceWatchState;
  workspaceWakes?: import("./workspace-run-state.js").WorkspaceWake[];
  workspaceInbox?: Rec<import("./chat-submissions.js").GroupInput[]>;
  workspaceReplies?: Rec<{
    author: P.WorkspaceAuthor; remaining: string[]; revision: number; sourceSubmissionId: number; cursor: number;
    remainingEfforts?: WorkspaceReplyEffort[];
    groupVoice?: true;
    passages?: WorkspacePassage[];
  }>;
  nextTicketNumber: number; tickets: Rec<T>; commandIndex: Rec; processedCommands?: Rec<ProcessedCommandEntry>;
  chatRequestTargets?: Rec; pausedChats?: Rec<D.InputSubmissionDraft[]>; conversationToTicket: Rec;
  workerRelayAdmissions?: Rec<number[]>;
  subagents?: Rec<P.SubagentRecord>; conversationToSubagent?: Rec; nextBoardNumber?: number; boards?: Rec<P.TaskBoardRecord>;
  topics?: Rec<P.TopicSummary>; conversationToTopic?: Rec; topicTitles?: Rec<TopicTitleJob>;
  voiceFactEntryIds?: Rec<number[]>;
  fileDeliveryFailures?: Rec<{ runEpoch: number; errors: Rec }>; ticketExecutionModes?: Rec<{ runEpoch: number; mode: P.ExecutionTrustMode }>;
  workerArtifacts?: Rec<P.ChatAttachment[]>; pendingMainArchiveFinalize?: P.MainArchiveFinalizeRecord;
  slots: { holders: string[]; writeHolders?: string[] };
};
export interface TicketExecutionScope { ticket: T; subagent?: P.SubagentRecord; isSubagent: boolean; role: string; readOnly: boolean }
// Optional for historical entries. The top-level pendingAssets is the union
// for a batch, never evidence that its primary member produced every file.
type WorkerRelayMember = {
  ticketId: string; runEpoch?: number; relayKey?: string; deliverableRevision?: string;
  memberId?: string; sourceEntryId?: number; pendingAssets?: string[]; overflowAssetId?: string;
};
export type WorkerRelayEntryData = WorkerRelayMember & {
  combinedMembers?: WorkerRelayMember[];
  title: string; role: string; state: P.WorkerReportState; summary: string;
  deliverable: string | null; question: string | null; sources?: P.WebSource[]; searchSuggestions?: string[];
};
export type WorkerWatchdogEntryData = { ticketId: string; title: string; role: string; reason: "stalled" | "long_running"; idleSec: number; runningSec: number; runEpoch: number };
export type WorkerRecoveryEntryData = { ticketId: string; rootTicketId: string; startedAt: number; attempt: number; runEpoch: number };
export type MediaRelayJobSummary = {
  jobId: string; operationId: string; capabilityId: string; capabilityName?: string; modelId: string;
  kind: "image" | "video"; status: "completed" | "failed" | "needs_user" | "needs_reconciliation"; assetIds: string[]; error?: string;
};
export type MediaRelayEntryData = { batchKey: string; jobs: MediaRelayJobSummary[]; createdAt: number };
export type CoordinatorEventKind = "host_action_request" | "host_action_result" | "connection_request" | "user_task_instruction" | "assistant_proactive_wake" | "main_scheduled_checkin";
export type CoordinatorEventEntryData = {
  eventKind?: CoordinatorEventKind; sourceEntryKind?: string; contextOnly?: boolean; at?: number;
  requestId?: string; ticketId?: string; state?: P.WorkerReportState; sources?: P.WebSource[]; searchSuggestions?: string[];
  connectionId?: string; envId?: string; envName?: string; manualText?: string;
  wakeId?: string; situationId?: string; wakeUrgency?: "normal" | "high" | "critical"; checkinId?: string; checkinDomain?: "health" | "general";
  privateContext?: boolean; suppressReplyNotification?: boolean; triggerChatId?: string; triggerSourceApp?: string; createdAt?: number;
};

// v4 makes task-private child results unreadable to older, unfiltered boards.
export const KULO_STATE_VERSION = 4;
export const WorkerRelayEntry = D.defineEntry<WorkerRelayEntryData>("kulo.worker_relay");
export const WorkerWatchdogEntry = D.defineEntry<WorkerWatchdogEntryData>("kulo.worker_watchdog");
export const WorkerRecoveryEntry = D.defineEntry<WorkerRecoveryEntryData>("kulo.worker_recovery");
export const MediaRelayEntry = D.defineEntry<MediaRelayEntryData>("kulo.media_relay");
export const CoordinatorEventEntry = D.defineEntry<CoordinatorEventEntryData>("kulo.coordinator_event");
const ROOT = +D.ROOT_CONVERSATION_ID;
const UNF = kset("queued running pausing waiting blocked");
const INT_K = new Set([WorkerRelayEntry.kind, WorkerRecoveryEntry.kind, WorkerWatchdogEntry.kind, MediaRelayEntry.kind, CoordinatorEventEntry.kind]);
const REC_K = new Set([...INT_K, D.UserEntry.kind, "kulo.user", "kulo.voice.delegation", RecoveryInput.kind]);

export const ownRecordValue = <T>(rec: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined =>
  rec && key && Object.hasOwn(rec, key) ? rec[key] : undefined;

export function recordProcessedCommand(s: S, cmdId: string | undefined, ticketId: string, action: string) {
  const c = cmdId?.trim();
  if (!c || c === "__proto__") return;
  s.processedCommands ??= {};
  const pc = s.processedCommands;
  pc[c] = { ticketId, action, at: Date.now() };
  const ks = Object.keys(pc);
  if (ks.length > 256) for (const k of ks.sort((a, b) => (pc[a]?.at ?? 0) - (pc[b]?.at ?? 0)).slice(0, -256)) delete pc[k];
}
export const KuloStateDoc = D.defineDoc<S & D.JsonObject>({
  kind: "kulo.state", version: KULO_STATE_VERSION, scope: "session", checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 32,
  initial: () => ({
    nextTicketNumber: 1, tickets: {}, commandIndex: {}, processedCommands: {}, conversationToTicket: {},
    subagents: {}, conversationToSubagent: {}, topics: {}, conversationToTopic: {}, slots: { holders: [] },
  }) as never,
  migrate: (val, v) => {
    // v3 data already has its ownership bindings. Do not rewrite old work.
    if (v === 3) return structuredClone(val) as S & D.JsonObject;
    if (v !== 1 && v !== 2) throw new Error(`Unsupported Kulo state migration from version ${v}`);
    const s = structuredClone(val) as S & D.JsonObject;
    if (v === 1) {
      eH(s);
      for (const t of vals(s.tickets)) {
        if (t.status !== "blocked") continue;
        t.waiting ??= { reason: "user", since: t.updatedAt, detail: t.latestReport?.question ?? t.latestReport?.summary ?? "等待用户确认" };
        if (vals(s.subagents).some((c) => c.ticketId === t.id && (c.state === "running" || c.state == null))) {
          t.status = "pausing";
          const h = eH(s);
          if (!h.includes(t.id)) h.push(t.id);
        } else {
          t.status = "waiting";
          rSl(s, t.id);
        }
      }
      eW(s);
    }
    if (s.topics?.root) {
      s.conversationToTopic ??= {};
      s.conversationToTopic[`${s.topics.root.conversationId}`] = "root";
    }
    return s;
  },
});
export function resolveActiveRootConversationId(s?: RS) {
  const r = s?.topics?.root;
  return r && r.deletedAt == null && safeInt(r.conversationId, 1) ? r.conversationId : ROOT;
}
export function isActiveRootConversation(cid: unknown, s?: RS) {
  const n = Number(cid);
  if (!safeInt(n, 1)) return false;
  const r = s?.topics?.root;
  return !r ? n === ROOT : r.deletedAt == null && r.conversationId === n && s?.conversationToTopic?.[`${n}`] === "root";
}
export function ensureDefaultRootTopic(s: S, agentName = "Kulo") {
  s.topics ??= {};
  s.conversationToTopic ??= {};
  if (!s.topics.root) {
    const now = Date.now();
    s.topics.root = { id: "root", conversationId: ROOT, title: `与 ${agentName} 对话`, master: true, createdAt: now, updatedAt: now };
  }
  s.conversationToTopic[`${s.topics.root.conversationId}`] = "root";
  return s.topics.root;
}
export function isOrchestratorConversation(cid: unknown, s?: RS) {
  const k = `${cid}`;
  if (ownRecordValue(s?.conversationToTicket, k) || ownRecordValue(s?.conversationToSubagent, k)) return false;
  return ownRecordValue(s?.conversationToTopic, k) ? true : cid === D.ROOT_CONVERSATION_ID && !ownRecordValue(s?.topics, "root");
}
export function resolveTicketExecutionScope(s: RS | undefined, cid: unknown): TicketExecutionScope | undefined {
  if (!s) return;
  const k = `${cid}`;
  const dr = ownRecordValue(s.tickets, ownRecordValue(s.conversationToTicket, k));
  if (dr) return { ticket: dr, isSubagent: false, role: dr.role, readOnly: !!dr.readOnly };
  const sub = ownRecordValue(s.subagents, ownRecordValue(s.conversationToSubagent, k));
  const t = sub ? ownRecordValue(s.tickets, sub.ticketId) : undefined;
  return sub && t ? { ticket: t, subagent: sub, isSubagent: true, role: sub.role, readOnly: !!(t.readOnly || sub.readOnly) } : undefined;
}
export const isInternalCoordinatorInputEntry = (e: E) => INT_K.has(e.kind);
export const isRecoveryInputBoundary = (e: E) => REC_K.has(e.kind) && !(isRecord(e.data) && e.data.workspaceParallel === true);
export const isAutomaticSystemInputEntry = (e: E) => CoordinatorEventEntry.is(e) ? e.data.eventKind !== "user_task_instruction" : INT_K.has(e.kind);
function bTxt(e: E) {
  const c = D.UserEntry.is(e) && e.model?.[0]?.role === "user" ? e.model[0].content : undefined;
  return typeof c === "string" ? c : Array.isArray(c) ? c.flatMap((p) => (isRecord(p) && p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n") : "";
}
export { bTxt as bareUserEntryText };
export const isLegacyInternalUserEntry = (e: E) => D.UserEntry.is(e) && P.isInternalCoordinatorPromptText(bTxt(e));
export const isLegacyAutonomousUserEntry = (e: E) => D.UserEntry.is(e) && P.isAutonomousCoordinatorPromptText(bTxt(e));

type LegS = { holders?: string[]; normalHolders?: string[]; urgentHolders?: string[] };
type StgT = Pick<T, "workspaceStaging" | "externalExecution">;
const legH = (r: LegS) => Array.isArray(r.holders)
  ? r.holders : [...new Set([...(Array.isArray(r.normalHolders) ? r.normalHolders : []), ...(Array.isArray(r.urgentHolders) ? r.urgentHolders : [])])];
function eH(s: S) {
  const r = s.slots as LegS;
  if (!Array.isArray(r.holders)) s.slots = { ...s.slots, holders: legH(r) };
  return s.slots.holders;
}
const isUnf = (t: Pick<T, "status">) => UNF.has(t.status);
function sCwd(t: StgT) {
  const ws = t.workspaceStaging;
  const ex = t.externalExecution;
  if (ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt && ws.stagedCwd) return ws.stagedCwd;
  return ex?.workspaceMode === "staged" && !ex.stagedAppliedAt && ex.stagedCwd ? ex.stagedCwd : undefined;
}
export { isUnf as isTicketUnfinished, sCwd as getActiveStagedCwd };
export const getEffectiveWorkspaceDir = (t: StgT & Pick<T, "workspaceDir">) => sCwd(t) ?? t.workspaceDir;
function setSt(t: T, st: P.TicketStatus, at: number) {
  const prev = t.status;
  const was = prev === "running" || prev === "pausing";
  const now = st === "running" || st === "pausing";
  if (was && !now) {
    if (t.startedRunningAt != null || t.accumulatedRunningMs != null) {
      t.accumulatedRunningMs = (t.accumulatedRunningMs ?? 0) + (t.startedRunningAt == null ? 0 : Math.max(0, at - t.startedRunningAt));
    }
    t.startedRunningAt = undefined;
  } else if (st === "running" && (!was || t.startedRunningAt == null)) {
    if (prev === "queued" && t.runEpoch === 1 && !t.accumulatedRunningMs && t.startedRunningAt == null) t.firstStartedAt ??= at;
    t.accumulatedRunningMs ??= 0;
    t.startedRunningAt = at;
  }
  if (st === "queued" && prev !== "queued") t.queuedAt = at;
  if (st === "ready" && prev !== "ready") t.completedAt = at;
  else if (st !== "ready" && st !== "closed") t.completedAt = undefined;
  if (st === "stopped" && prev !== "stopped") t.stoppedAt = at;
  else if (st !== "stopped" && st !== "closed") t.stoppedAt = undefined;
  t.status = st;
  if (st !== prev) t.updatedAt = at;
}
const hasSub = (s: RS, id: string) => vals(s.subagents).some((x) => x.ticketId === id && (x.state === "running" || (x.state == null && x.lastSummary == null)));
export { setSt as transitionTicketStatus, hasSub as hasActiveSubagents };
const phones = (t: RT) => t.androidDeviceIds ?? (t.executionDomain === "android" ? [t.envId] : []);
const sharePhone = (a: RT, b: RT) => phones(a).some(id => phones(b).includes(id));
function shW(a: RT, b: RT) {
  if (sharePhone(a, b)) return true;
  if (a.executionDomain === "android" || b.executionDomain === "android" || a.envId !== b.envId) return false;
  if (a.directoryId && a.directoryId === b.directoryId) return true;
  const isW = (v: string) => /^[a-z]:[\\/]|^\\\\/i.test(v);
  const w = isW(a.workspaceDir);
  if (w !== isW(b.workspaceDir)) return false;
  const p = w ? path.win32 : path.posix;
  const norm = (v: string) => ((n) => (w ? n.toLowerCase() : n))(p.normalize(v).replace(/[\\/]+$/, "") || p.parse(v).root);
  const l = norm(a.workspaceDir);
  const r = norm(b.workspaceDir);
  const has = (x: string, y: string) => ((d) => !d || (!d.startsWith(`..${p.sep}`) && d !== ".." && !p.isAbsolute(d)))(p.relative(x, y));
  return has(l, r) || has(r, l);
}
export { shW as ticketsShareWriteScope };
const wEx = (t: RT) => !!(t.readOnly || (t.externalExecution && t.projectId && t.externalExecution.workspaceMode === "read_only"));
const nLk = (t: RT) => !!(t.cleanupPending || hasApply(t) || (t.status === "waiting" && t.waiting?.reason === "quota"));
export const isTicketHoldingWriteLock = (t: RT) => !wEx(t) && (t.status === "running" || t.status === "pausing" || nLk(t));

/** Cleanup includes superseded and stopped epochs. Authorization for new work
 * and result delivery uses the stricter executionRouteCurrent check. */
export function isExecutionChildOf(parent: RT, child: RT) {
  const r = child.executionRoute;
  return parent.executionRoute?.kind === "own" && r?.kind === "assignment" && r.version === 1
    && r.parentId === parent.id && child.id !== parent.id && child.originConversationId === parent.originConversationId
    && child.originTopicId === parent.originTopicId;
}

export function stopsChildTicket(parent: RT, child: RT) {
  return child.id !== parent.id && (child.parentTicketId === parent.id || isExecutionChildOf(parent, child))
    && (isUnf(child) || !!child.cleanupPending);
}

/** A parked owner still owns any unmerged draft. Never queue another writer
 * that would need that same lock to finish and wake its owner. */
export function executionWriteConflict(s: RS, parent: RT, child: RT) {
  const conflicts = (other: RT) => sharePhone(other, child) || (!wEx(other) && !wEx(child) && shW(other, child));
  return conflicts(parent) || vals(s.tickets).some(other =>
    other.id !== child.id && other.executionRoute?.kind === "assignment" && other.executionRoute.parentId === parent.id
      && (isUnf(other) || nLk(other)) && conflicts(other));
}

/** Change the scheduling epoch only for this intent. A cancellation or an
 * edit must never adopt work left behind by a different execution. */
export function rebindExecutionAssignments(s: S, parent: T, nextEpoch: number) {
  const owner = parent.executionRoute;
  if (owner?.kind !== "own" || owner.version !== 1) return;
  for (const child of vals(s.tickets)) {
    const r = child.executionRoute;
    if (r?.kind === "assignment" && isExecutionChildOf(parent, child) && r.parentEpoch === parent.runEpoch
        && r.revision === owner.revision) r.parentEpoch = nextEpoch;
  }
}

const ws = new Set<() => void>();
let wP = false;
function wAll() {
  if (!ws.size || wP) return;
  wP = true;
  setTimeout(() => {
    wP = false;
    for (const w of [...ws]) w();
  }, 0).unref?.();
}
export { wAll as notifySlotWaiters };
export function waitForSlotWake(setTimer: (cb: () => void, ms: number) => () => void, sig?: AbortSignal, fbMs = 2_000): Promise<boolean> {
  if (sig?.aborted) return Promise.resolve(true);
  return new Promise((res) => {
    let d = false;
    const end = (ab: boolean) => {
      if (d) return;
      d = true;
      ws.delete(wake);
      off();
      sig?.removeEventListener("abort", abort);
      res(ab);
    };
    const wake = () => end(false);
    const abort = () => end(true);
    ws.add(wake);
    sig?.addEventListener("abort", abort, { once: true });
    const off = setTimer(wake, fbMs);
  });
}
function dropH(list: string[], id: string) {
  const nx = list.filter((x) => x !== id);
  if (nx.length !== list.length) wAll();
  return nx;
}
function eW(s: S) {
  const h = eH(s);
  const set = new Set((s.slots.writeHolders ?? []).filter((id) => !!ownRecordValue(s.tickets, id)));
  for (const id of h) {
    const tk = ownRecordValue(s.tickets, id);
    if (tk && !wEx(tk)) set.add(id);
  }
  for (const t of vals(s.tickets)) if (nLk(t) && !wEx(t)) set.add(t.id);
  s.slots.writeHolders = [...set];
  return s.slots.writeHolders;
}
const canW = (s: S, t: RT, wh: readonly string[]) => wEx(t) || !wh.some((id) => {
  const holder = ownRecordValue(s.tickets, id);
  return id !== t.id && Boolean(holder && shW(t, holder));
});
const qCand = (t: RT) => t.status === "queued" && !t.cleanupPending && (!t.waiting || t.waiting.reason === "project");
const qOrd = (a: RT, b: RT) => (a.queuedAt ?? a.createdAt) - (b.queuedAt ?? b.createdAt) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
export function tryClaimSlot(s: S, id: string, max: number, o: { isRunnable?: (t: RT) => boolean } = {}) {
  const h = eH(s);
  const wh = eW(s);
  const hs = new Set(h);
  if (hs.has(id) || h.length >= max) return hs.has(id);
  const me = ownRecordValue(s.tickets, id);
  if (me) {
    if (!qCand(me) || o.isRunnable?.(me) === false || !canW(s, me, wh)) return false;
    let older = 0;
    for (const t of vals(s.tickets)) {
      if (t.id === id || !qCand(t) || hs.has(t.id) || qOrd(t, me) >= 0 || o.isRunnable?.(t) === false || !canW(s, t, wh)) continue;
      if (!wEx(t) && !wEx(me) && shW(t, me)) return false;
      older++;
    }
    if (h.length + older >= max) return false;
  }
  h.push(id);
  if (me && !wEx(me) && !wh.includes(id)) wh.push(id);
  return true;
}
function rWr(s: S, id: string, o: { force?: boolean } = {}) {
  const t = ownRecordValue(s.tickets, id);
  if (!o.force && (t?.cleanupPending || (t && hasApply(t)))) return false;
  s.slots.writeHolders = dropH(eW(s), id);
  return true;
}
function rSl(s: S, id: string, o: { force?: boolean; releaseWrite?: boolean } = {}) {
  if (!o.force && hasSub(s, id)) return false;
  eW(s);
  s.slots.holders = dropH(eH(s), id);
  if (o.releaseWrite !== false) rWr(s, id);
  return true;
}
export { rWr as releaseProjectWrite, rSl as releaseSlot };
export const computeSlotSummary = (s: RS, max: number, qc = vals(s.tickets).reduce((n, t) => n + +(t.status === "queued"), 0)): P.SlotSummary =>
  ({ used: legH(s.slots as LegS).length, max, queuedCount: qc });
export const listSortedTopics = (s: RS) => vals(s.topics).filter((t) => t.deletedAt == null).map(t => {
  const topic = t.assistant || t.collaboration || t.assistantMessageAts ? clone(t) : { ...t };
  if (topic.collaboration) delete topic.collaboration.adminId;
  return topic;
})
  .sort((a, b) => +!!b.pinned - +!!a.pinned || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
type PreviewMessage = Pick<P.ChatDisplayItem, "role" | "text" | "createdAt" | "voiceSummary" | "attachments" | "parts" | "delivery">;
export type TopicPreview = { preview: string; at?: number; lastAssistantMessageAt?: number; assistantMessageAts?: number[] };
const sameNumberList = (a?: readonly number[], b?: readonly number[]) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
export function summarizeTopicPreview(ms: readonly PreviewMessage[], max = 140): TopicPreview | undefined {
  // A preview may describe the user's next question even when the previous
  // reply is still unread. A single outgoing row must never advance its time.
  const reply = ms.findLast(m => !m.delivery && P.isUserFacingAssistantMessage(m));
  const lastAssistantMessageAt = reply?.createdAt ?? 0;
  const assistantMessageAts = P.recentAssistantMessageAts(ms);
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (!m || (m.role !== "assistant" && m.role !== "user" && !m.voiceSummary)) continue;
    const raw = m.text.trim() || (m === reply ? m.attachments?.[0]?.name || "[content]" : "");
    const c = raw.replace(/```[\s\S]*?```/g, " [code] ").replace(/[#>*_`~]+/g, " ").replace(/\s+/g, " ").trim();
    if (!c) continue;
    const preview = c.length > max ? `${c.slice(0, max - 1).trimEnd()}…` : c;
    return compact({
      preview,
      at: typeof m.createdAt === "number" && m.createdAt > 0 ? m.createdAt : undefined,
      lastAssistantMessageAt,
      assistantMessageAts: assistantMessageAts.length ? assistantMessageAts : undefined,
    });
  }
}
export function applyTopicPreview(t: P.TopicSummary, lt: TopicPreview | undefined, fbAt: number) {
  if (!lt) return false;
  const at = lt.at ?? fbAt;
  const replyAt = lt.lastAssistantMessageAt;
  const advanced = replyAt !== undefined && replyAt > (t.lastAssistantMessageAt ?? -1);
  if (advanced) t.lastAssistantMessageAt = replyAt;
  let atsChanged = false;
  if (lt.assistantMessageAts?.length) {
    const nextTail = lt.assistantMessageAts.at(-1) ?? 0;
    const prevTail = t.assistantMessageAts?.at(-1) ?? 0;
    if ((nextTail > prevTail || (nextTail === prevTail && lt.assistantMessageAts.length >= (t.assistantMessageAts?.length ?? 0)))
      && !sameNumberList(t.assistantMessageAts, lt.assistantMessageAts)) {
      t.assistantMessageAts = [...lt.assistantMessageAts];
      atsChanged = true;
    }
  }
  if (t.lastMessagePreview === lt.preview && (t.lastMessageAt ?? 0) >= at) return advanced || atsChanged;
  t.lastMessagePreview = lt.preview;
  t.lastMessageAt = Math.max(t.lastMessageAt ?? 0, at);
  return true;
}
export function enrichTopicPreview(t: P.TopicSummary, c: TopicPreview | undefined, healthSummary: string): P.TopicSummary {
  if (!c) return t;
  if (c.lastAssistantMessageAt !== undefined && c.lastAssistantMessageAt > (t.lastAssistantMessageAt ?? -1))
    t = { ...t, lastAssistantMessageAt: c.lastAssistantMessageAt };
  if (c.assistantMessageAts?.length && (c.assistantMessageAts.at(-1) ?? 0) >= (t.assistantMessageAts?.at(-1) ?? 0))
    t = { ...t, assistantMessageAts: c.assistantMessageAts };
  const diff = (t.lastMessageAt ?? 0) - (c.at ?? 0);
  if (t.lastMessagePreview && (diff > 0 || (diff === 0 && c.preview !== healthSummary))) return t;
  return { ...t, lastMessagePreview: c.preview, ...(c.at ? { lastMessageAt: c.at } : {}) };
}
const STG_K = ["stagedCwd", "stagedDiff"] as const;
function clrS(t: T, now: number) {
  if (t.workspaceStaging && !t.workspaceStaging.appliedAt) {
    t.workspaceStaging.discardedAt = now;
    for (const k of STG_K) delete t.workspaceStaging[k];
  }
  if (t.externalExecution && !t.externalExecution.stagedAppliedAt) for (const k of STG_K) delete t.externalExecution[k];
}
export function discardPendingTopicStagedTickets(s: S, tid: string, now: number) {
  const out: T[] = [];
  for (const t of vals(s.tickets)) {
    if ((t.originTopicId ?? "root") !== tid || !hasApply(t)) continue;
    out.push(clone(t));
    clrS(t, now);
    rWr(s, t.id, { force: true });
    t.updatedAt = now;
  }
  return out;
}
const mT = (t: T, tid: string, cid?: number) => t.originTopicId === tid || (cid != null && t.originConversationId === cid);
export { mT as matchesTopicTicket };
export const findBlockingTopicTickets = (s: RS, tid: string, cid?: number) => vals(s.tickets).filter((t) => mT(t, tid, cid) && (isUnf(t) || hasApply(t)));
export function closeSettledTicketsForDeletedTopic(s: S, tid: string, now: number, cid?: number) {
  if (cid != null && s.voiceFactEntryIds) delete s.voiceFactEntryIds[String(cid)];
  let closedCount = 0;
  const stagedToDiscard: T[] = [];
  for (const t of vals(s.tickets)) {
    if (!mT(t, tid, cid) || t.status === "closed" || isUnf(t) || t.cleanupPending || hasApply(t)) continue;
    if (sCwd(t)) {
      stagedToDiscard.push(clone(t));
      clrS(t, now);
    }
    setSt(t, "closed", now);
    for (const k of ["quotaPause", "runHealthStuck", "modelEscalation"] as const) delete t[k];
    for (const k of ["waiting", "activeTaskId", "resumePrompt", "resumeAttachmentIds", "wakePending"] as const) t[k] = undefined;
    if (t.schedule) t.schedule.nextRunAt = null;
    rWr(s, t.id);
    const pr = t.recovery;
    t.recovery = undefined;
    if (pr) {
      for (const r of vals(s.tickets)) {
        if (r.id !== t.id && (r.recovery?.rootTicketId ?? r.id) === (pr.rootTicketId ?? t.id) && r.recovery?.startedAt === pr.startedAt) {
          r.recovery = undefined;
          r.autoRecoverySuppressed = true;
        }
      }
    }
    t.closure = { kind: "obsolete", reason: "会话已删除", at: now };
    t.updatedAt = now;
    closedCount++;
  }
  return { closedCount, stagedToDiscard };
}
