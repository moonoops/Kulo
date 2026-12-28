import { defineEntry, ROOT_CONVERSATION_ID, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { projectScope } from "./chat-project-scope.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { ProjectError, type KuloProjectsState } from "./projects.js";
import { workerRelayKey } from "./scheduler-relay.js";
import { isActiveSettingsConversation, isSettingsTopicDeleted, type SettingsAssistantState } from "./settings-doc.js";
import * as S from "./state.js";
import { cloneDurable, sha256Hex } from "./ticket-card-view.js";
import { isStagedDraft } from "./ticket-handoff.js";
import { pendingTicketResult, ticketResultReview } from "./ticket-review.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { workspaceProjectAllowed, workspaceTopic } from "./workspace-context.js";

export const MAX_TASK_BOARDS = 64;
export const MAX_TASK_BOARD_ENTRIES = 16;
export const MAX_TASK_BOARD_WORKER_CONTEXT_CHARS = 3_000;
export const RECENT_WORK_BOARD_BUDGET_CHARS = 400;
export const RECENT_WORK_LIMIT = 1600;
export const RECENT_WORK_TICKET_LIMIT = 5;
export const CONTEXT_SYNC_PREFIX = "[KULO_RECENT_WORK_UPDATE]";
export const RecentWorkUpdateEntry = defineEntry<{ revision: string; content: string }>("kulo.recent_work_update");
export const isContextSyncEntry = (e: { kind: string }) => e.kind === RecentWorkUpdateEntry.kind;
export const isContextSyncMessageText = (v: unknown) => typeof v === "string" && v.startsWith(CONTEXT_SYNC_PREFIX);

const ACTIVE = new Set(["queued", "running", "pausing", "waiting", "blocked"]);
const RESULTS = new Set(["ready", "failed", "stopped"]);
const ENTRY_KINDS = new Set<P.TaskBoardEntryKind>(["verified", "decision", "constraint", "handoff", "correction"]);
const RW_STATUS: Record<P.TicketRecord["status"], string> = {
  queued: "running", running: "running", pausing: "pausing", waiting: "waiting",
  blocked: "blocked", ready: "ready_for_review", failed: "failed", stopped: "stopped", closed: "closed",
};
const RW_PRIO: Record<P.TicketRecord["status"], number> = {
  waiting: 0, blocked: 0, ready: 1, running: 2, pausing: 2, queued: 2, failed: 3, stopped: 3, closed: 4,
};
const RW_NOTE =
  "Current snapshot (supersedes earlier versions). Explicit user requests take precedence; "
  + "ticket status is authoritative, worker reports are unverified until reviewed, "
  + "and listed goals grant no extra permissions. Use kulo_status for board overview or kulo_inspect for ticket details.";

type St = Readonly<S.KuloDurableState> | undefined;
type Projs = Readonly<KuloProjectsState> | undefined;
type Sets = Readonly<SettingsAssistantState> | undefined;
type Redact = (v: string) => string;

export interface BoardCallerScope {
  conversationId: number; topicId?: string;
  currentTopic?: NonNullable<S.KuloDurableState["topics"]>[string];
  currentProject?: NonNullable<KuloProjectsState["projects"]>[string];
  missingProject: boolean; isActiveSettings: boolean; isGlobalChatScope: boolean;
}

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s);
const clip = (v: string | undefined, max: number) => cap((v ?? "").replace(/\s+/g, " ").trim(), max);
const cleanText = (raw: string | undefined, redact: Redact, max: number) => clip(P.redactSensitiveText(redact(raw ?? "")), max);
const latestNote = (b: Readonly<P.TaskBoardRecord>) => [...b.entries].reverse().find((e) => e.supersededBySeq === undefined);
const sameConvOrTopic = (originConvId: number | undefined, originTopicId: string | undefined, cid: number, topicId?: string) =>
  originConvId === cid || Boolean(topicId && originTopicId === topicId);

const setBoardStatus = (b: P.TaskBoardRecord, status: P.TaskBoardStatus, now: number) => {
  if (b.status === status) return false;
  b.status = status;
  if (status === "archived") b.archivedAt = now;
  else delete b.archivedAt;
  return true;
};

function currentProjectKey(projectId: string, projs: Projs) {
  try {
    return projectScope({ projectId }, projs);
  } catch (err) {
    if (err instanceof ProjectError) return null;
    throw err;
  }
}

export function resolveBoardCallerScope(st: St, projs: Projs, sets: Sets, convId: number): BoardCallerScope {
  const isActiveSettings = isActiveSettingsConversation(convId, sets);
  const tid = S.ownRecordValue(st?.conversationToTopic, String(convId));
  const topic = st?.workspaceLanes?.[convId] ? workspaceTopic(st, convId) : S.ownRecordValue(st?.topics, tid);
  const currentTopic = topic?.deletedAt === undefined ? topic : undefined;
  const pid = currentTopic?.projectId;
  const currentProject = pid && currentProjectKey(pid, projs) ? S.ownRecordValue(projs?.projects, pid) : undefined;
  return compact({
    conversationId: convId, topicId: currentTopic?.id, currentTopic, currentProject,
    missingProject: Boolean(currentTopic?.projectId && !currentProject), isActiveSettings,
    isGlobalChatScope: !isActiveSettings && (S.isActiveRootConversation(convId, st) || Boolean(currentTopic?.master)),
  });
}

const unavailable = (b: Readonly<P.TaskBoardRecord>, st: St, projs: Projs) =>
  b.projectId !== undefined ? (!b.projectScope || b.projectScope !== currentProjectKey(b.projectId, projs))
    : Boolean(b.projectScope) || S.ownRecordValue(st?.topics, b.originTopicId)?.deletedAt !== undefined;

type Origin = { originTopicId?: string; originConversationId?: number };
const sameOrigin = (a: Origin, b: Origin) => a.originTopicId === b.originTopicId && a.originConversationId === b.originConversationId;
const scoped = (topic?: P.TopicSummary) => !!topic?.collaboration && topic.id !== "root";

// A project directory authorizes file access. It does not merge separate
// discussions. Historical project topics still share their own project boards.
function discussionAllows(sc: Readonly<BoardCallerScope>, st: St, ref: Origin, member: boolean) {
  const cid = ref.originConversationId;
  const origin = cid && st?.workspaceLanes?.[cid] ? workspaceTopic(st, cid) : S.ownRecordValue(st?.topics, ref.originTopicId);
  if (cid && st?.workspaceLanes?.[cid] && !origin) return false;
  if (!member && !scoped(sc.currentTopic) && !scoped(origin)) return true;
  return !!origin && origin.deletedAt === undefined && !origin.archived && !origin.archivedFromRoot
    && origin.conversationId === ref.originConversationId && ref.originConversationId === sc.conversationId
    && ref.originTopicId === sc.currentTopic?.id;
}

function ticketDiscussionAllows(t: Readonly<P.TicketRecord>, sc: Readonly<BoardCallerScope>, st: St) {
  return discussionAllows(sc, st, t, !!t.memberExecution) && (!t.memberExecution || !!st && memberTicketInScope(st, t));
}

function boardDiscussionAllows(b: Readonly<P.TaskBoardRecord>, sc: Readonly<BoardCallerScope>, st: St) {
  if (!discussionAllows(sc, st, b, false)) return false;
  // Titles, keywords and notes may all have been derived from a linked ticket.
  // An old mixed-scope board cannot safely be returned by filtering only its list.
  const ids = new Set([...b.ticketIds, ...b.entries.flatMap(e => e.ticketId ? [e.ticketId] : [])]);
  for (const id of ids) {
    const t = S.ownRecordValue(st?.tickets, id);
    if (!t || !ticketDiscussionAllows(t, sc, st) || (t.memberExecution && !sameOrigin(t, b))) return false;
  }
  return true;
}

export function canAccessTaskBoard(b: Readonly<P.TaskBoardRecord>, sc: Readonly<BoardCallerScope>, st: St, projs: Projs) {
  if (sc.isActiveSettings || sc.missingProject || unavailable(b, st, projs) || !boardDiscussionAllows(b, sc, st)) return false;
  if (b.projectId && scoped(sc.currentTopic)) return workspaceProjectAllowed(sc.currentTopic, S.ownRecordValue(projs?.projects, b.projectId));
  if (sc.currentProject) return b.projectId === sc.currentProject.id || (!b.projectId && b.originTopicId === sc.currentTopic?.id);
  return sc.isGlobalChatScope || (!b.projectId && sameConvOrTopic(b.originConversationId, b.originTopicId, sc.conversationId, sc.currentTopic?.id));
}

export function canAccessTicketInScope(t: Readonly<P.TicketRecord>, sc: Readonly<BoardCallerScope>, st: St, projs: Projs) {
  if (sc.isActiveSettings || sc.missingProject || !ticketDiscussionAllows(t, sc, st)) return false;
  if (st && (pendingTicketResult(t) || ticketResultReview({ state: st, projects: projs }, t))) return false;
  if (t.projectId && S.ownRecordValue(projs?.projects, t.projectId)?.deletedAt !== undefined) return false;
  if (t.originTopicId && S.ownRecordValue(st?.topics, t.originTopicId)?.deletedAt !== undefined) return false;
  if (sc.currentProject) return t.projectId === sc.currentProject.id || sameConvOrTopic(t.originConversationId, t.originTopicId, sc.conversationId, sc.currentTopic?.id);
  return sc.isGlobalChatScope || sameConvOrTopic(t.originConversationId ?? Number(ROOT_CONVERSATION_ID), t.originTopicId, sc.conversationId, sc.currentTopic?.id);
}

function lockBoardProject(b: P.TaskBoardRecord, projId: string | undefined, originConvId: number, st: Readonly<S.KuloDurableState>, projs: Projs) {
  if (b.projectId) {
    if (projId !== b.projectId) throw new ProjectError(409, "board_project_mismatch", `交接板 '${b.id}' 已锁定至目录 '${b.projectId}'，不能挂载其他目录或未关联目录的工单。`);
    return;
  }
  if (!projId) return;
  for (const tid of b.ticketIds) {
    const pr = S.ownRecordValue(st.tickets, tid);
    if (!pr) continue;
    if (pr.projectId && pr.projectId !== projId) throw new ProjectError(409, "board_project_mismatch", `交接板 '${b.id}' 已关联其他目录的工单，不能跨目录绑定。`);
    if (!pr.projectId && (pr.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== originConvId) {
      throw new ProjectError(409, "board_project_mismatch", `交接板 '${b.id}' 属于其他会话的独立任务，不能绑定到当前目录。`);
    }
  }
  b.projectScope = projectScope({ projectId: projId }, projs)!;
  b.projectId = projId;
}

function extractKeywords(texts: readonly (string | undefined)[]) {
  const out: string[] = [], seen = new Set<string>();
  for (const raw of texts) {
    if (!raw) continue;
    for (const m of raw.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]{1,31}|[\u4e00-\u9fff]{2,8}/g)) {
      const c = m[0].toLowerCase().trim();
      if (c.length < 2 || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      if (out.length >= 24) return out;
    }
  }
  return out;
}

const mergeKw = (cur: readonly string[], extra: readonly (string | undefined)[]) => [...new Set([...cur, ...extractKeywords(extra)])].slice(0, 24);
const hasActiveTicket = (st: St, b: Readonly<P.TaskBoardRecord>) =>
  b.ticketIds.some((id) => { const tk = S.ownRecordValue(st?.tickets, id); return Boolean(tk && ACTIVE.has(tk.status)); });
const linkTicket = (b: P.TaskBoardRecord, tid: string, kw: readonly (string | undefined)[], t?: P.TicketRecord) => {
  b.ticketIds = [...b.ticketIds.filter((i) => i !== tid), tid].slice(-32);
  if (t && t.boardId !== b.id) {
    const receipt = t.finalRelay;
    const valid = receipt && (receipt.state === "submitted" || receipt.state === "inline") && receipt.runEpoch === t.runEpoch
      && workerRelayKey(t) === (receipt.viewKey ?? receipt.key);
    t.boardId = b.id;
    if (valid) receipt.viewKey = workerRelayKey(t);
  }
  b.keywords = mergeKw(b.keywords, kw);
};

function requireBoard<T extends Readonly<P.TaskBoardRecord>>(b: T | undefined, id: string, sc: Readonly<BoardCallerScope>, st: St, projs: Projs): T {
  if (!b || !canAccessTaskBoard(b, sc, st, projs)) throw new ProjectError(404, "board_not_found", `任务交接板 '${id}' 不存在或当前会话无权访问。`);
  return b;
}

function createTaskBoardInTx(
  st: S.KuloDurableState, projs: Projs,
  p: { title: string; goal?: string; projectId?: string; originTopicId: string; originConversationId: number; now: number },
  redact: Redact,
): P.TaskBoardRecord {
  st.boards ??= {};
  const num = st.nextBoardNumber ?? 1;
  st.nextBoardNumber = num + 1;
  const id = `B-${String(num).padStart(4, "0")}`;
  const title = cleanText(p.title, redact, 60) || `协作板 ${id}`;
  const goal = cleanText(p.goal ?? p.title, redact, 240);
  st.boards[id] = compact({
    id, title, goal, status: "active" as const, projectId: p.projectId, originTopicId: p.originTopicId,
    projectScope: projectScope(p, projs) ?? undefined,
    originConversationId: p.originConversationId, keywords: extractKeywords([title, goal]),
    ticketIds: [] as string[], entries: [] as P.TaskBoardEntry[], nextEntrySeq: 1,
    createdAt: p.now, updatedAt: p.now, lastEntryAt: p.now,
  });
  const all = Object.values(st.boards);
  if (all.length > MAX_TASK_BOARDS) {
    all.sort((a, b) =>
      (Number(hasActiveTicket(st, a)) - Number(hasActiveTicket(st, b)))
      || (Number(a.status !== "archived") - Number(b.status !== "archived"))
      || ((a.archivedAt ?? a.lastEntryAt) - (b.archivedAt ?? b.lastEntryAt)),
    );
    for (const drop of all.slice(0, all.length - MAX_TASK_BOARDS)) delete st.boards[drop.id];
  }
  return st.boards[id]!;
}

export function attachDispatchedTicketToBoardInTx(
  st: S.KuloDurableState, projs: Projs, sets: Sets,
  p: {
    ticketId: string; ticketTitle: string; ticketGoal: string; ticketProjectId?: string; originConversationId: number;
    originTopicId: string; requestedBoardId?: string; requestedBoardTitle?: string; reviewTicket?: P.TicketRecord; now: number;
  },
  redact: Redact,
) {
  const sc = resolveBoardCallerScope(st, projs, sets, p.originConversationId);
  const bid = p.requestedBoardId?.trim() || p.reviewTicket?.boardId?.trim();
  const btitle = p.requestedBoardTitle?.trim();
  if (bid) {
    const b = requireBoard(S.ownRecordValue(st.boards, bid), bid, sc, st, projs);
    if (!sameOrigin(p, b)) throw new ProjectError(403, "board_forbidden", "成员任务只能关联原会话的交接板。");
    lockBoardProject(b, p.ticketProjectId, p.originConversationId, st, projs);
    if (setBoardStatus(b, "active", p.now)) b.lastEntryAt = p.now;
    linkTicket(b, p.ticketId, [p.ticketTitle, p.ticketGoal]);
    b.updatedAt = p.now;
    return b.id;
  }
  if (!btitle && !p.reviewTicket) return undefined;
  const b = createTaskBoardInTx(st, projs, compact({
    title: btitle || p.reviewTicket!.title, goal: p.reviewTicket ? p.reviewTicket.goal : p.ticketGoal,
    projectId: p.ticketProjectId ?? p.reviewTicket?.projectId, originTopicId: p.originTopicId,
    originConversationId: p.originConversationId, now: p.now,
  }), redact);
  if (p.reviewTicket) linkTicket(b, p.reviewTicket.id, [p.reviewTicket.title], p.reviewTicket);
  linkTicket(b, p.ticketId, [p.ticketTitle, p.ticketGoal]);
  return b.id;
}

function ticketEvidence(t: Readonly<P.TicketRecord>) {
  const staged = t.externalExecution?.stagedDiff ?? t.workspaceStaging?.stagedDiff;
  const paths = staged ? [...new Set([...staged.added, ...staged.modified, ...staged.deleted])].slice(0, 12) : [];
  const applied = Boolean(t.externalExecution?.stagedAppliedAt ?? t.workspaceStaging?.appliedAt);
  const refs = [
    ...(t.latestReport?.attachments ?? []).map((a) => `${a.id} (${a.name})`),
    ...(t.latestReport?.overflowAsset ? [`${t.latestReport.overflowAsset.id} (${t.latestReport.overflowAsset.name})`] : []),
  ].slice(0, 4);
  return compact({
    mergedPaths: paths.length && applied ? paths : undefined,
    stagedPaths: paths.length && !applied ? paths : undefined,
    artifactRefs: refs.length ? refs : undefined,
  });
}

export function writeTaskBoardInTx(
  st: S.KuloDurableState, projs: Projs, sets: Sets,
  p: {
    commandId: string; conversationId: number; boardId?: string; boardTitle?: string; goal?: string;
    ticketId?: string; kind?: P.TaskBoardEntryKind; note?: string; supersedesSeq?: number; status?: P.TaskBoardStatus; now: number;
  },
  redact: Redact,
) {
  const cmd = p.commandId.trim();
  if (!cmd) throw new ProjectError(400, "invalid_command_id", "写入交接板需要有效的 command_id。");
  const sc = resolveBoardCallerScope(st, projs, sets, p.conversationId);
  if (sc.missingProject) throw new ProjectError(403, "board_forbidden", "当前目录不可用。");
  if (sc.isActiveSettings) throw new ProjectError(403, "board_forbidden", "设置助手会话不能操作任务交接板。");

  const prior = S.ownRecordValue(st.processedCommands, cmd);
  if (prior?.action === "board.write") {
    const ex = S.ownRecordValue(st.boards, prior.ticketId);
    if (ex && canAccessTaskBoard(ex, sc, st, projs)) return { board: cloneDurable(ex), deduplicated: true };
  }
  let linked: P.TicketRecord | undefined;
  if (p.ticketId?.trim()) {
    linked = S.ownRecordValue(st.tickets, p.ticketId.trim());
    if (!linked || !canAccessTicketInScope(linked, sc, st, projs)) throw new ProjectError(404, "ticket_not_found", `任务 '${p.ticketId}' 不存在或无权引用。`);
  }
  const targetId = p.boardId?.trim() || linked?.boardId?.trim();
  const b = targetId
    ? requireBoard(S.ownRecordValue(st.boards, targetId), targetId, sc, st, projs)
    : (() => {
        const title = p.boardTitle?.trim() || linked?.title;
        if (!title) throw new ProjectError(400, "board_title_required", "新建交接板须提供 board_title 或 ticket_id。");
        return createTaskBoardInTx(st, projs, compact({
          title, goal: p.goal?.trim() || linked?.goal || title, projectId: linked?.projectId ?? sc.currentProject?.id,
          originTopicId: sc.topicId ?? linked?.originTopicId ?? "root", originConversationId: p.conversationId, now: p.now,
        }), redact);
      })();

  if (linked) {
    if (linked.memberExecution && !sameOrigin(linked, b)) throw new ProjectError(403, "board_forbidden", "成员任务只能关联原会话的交接板。");
    lockBoardProject(b, linked.projectId, p.conversationId, st, projs);
    linkTicket(b, linked.id, [linked.title], linked);
  }
  if (p.boardTitle?.trim()) b.title = cleanText(p.boardTitle, redact, 60) || b.title;
  if (p.goal?.trim()) b.goal = cleanText(p.goal, redact, 240) || b.goal;

  let sub = false;
  const note = p.note?.trim() ? cleanText(p.note, redact, 320) : "";
  if (note) {
    const seq = b.nextEntrySeq++;
    const kind: P.TaskBoardEntryKind = p.kind && ENTRY_KINDS.has(p.kind) ? p.kind : "verified";
    const next = b.entries.map((e) =>
      p.supersedesSeq !== undefined && e.seq === p.supersedesSeq && e.supersededBySeq === undefined ? { ...e, supersededBySeq: seq } : e,
    );
    next.push(compact({ seq, kind, note, ticketId: linked?.id, role: linked?.role, ...(linked ? ticketEvidence(linked) : {}), at: p.now }));
    b.entries = next.slice(-MAX_TASK_BOARD_ENTRIES);
    b.keywords = mergeKw(b.keywords, [b.title, b.goal, note]);
    sub = true;
  }
  if (p.status && setBoardStatus(b, p.status, p.now)) sub = true;
  b.updatedAt = p.now;
  if (sub) b.lastEntryAt = p.now;
  S.recordProcessedCommand(st, cmd, b.id, "board.write");
  return { board: cloneDurable(b), deduplicated: false };
}

export function searchTaskBoards(
  st: St, projs: Projs, sets: Sets, convId: number, query: string, includeArchived = true, redact: Redact = (v) => v,
): P.TaskBoardSearchMatch[] {
  const sc = resolveBoardCallerScope(st, projs, sets, convId);
  if (sc.isActiveSettings || sc.missingProject) return [];
  const q = query.trim().toLowerCase(), terms = extractKeywords([query]);
  const hitPts = (s: string, qp: number, tp: number) => (s.includes(q) ? qp : terms.some((t) => s.includes(t)) ? tp : 0);
  const scored: Array<{ board: P.TaskBoardRecord; score: number }> = [];
  for (const b of Object.values(st?.boards ?? {})) {
    if (!canAccessTaskBoard(b, sc, st, projs) || (!includeArchived && b.status === "archived")) continue;
    let score = !q ? (b.status === "active" ? 10 : 5) : 0;
    if (q) {
      const tl = b.title.toLowerCase(), gl = b.goal.toLowerCase();
      score += (b.id.toLowerCase() === q ? 100 : 0) + (tl.includes(q) ? 40 : 0) + (gl.includes(q) ? 25 : 0);
      for (const t of terms) {
        score += (tl.includes(t) ? 12 : 0) + (gl.includes(t) ? 8 : 0) + (b.keywords.some((k) => k.includes(t) || t.includes(k)) ? 6 : 0);
      }
      for (const tid of b.ticketIds) {
        const tk = S.ownRecordValue(st?.tickets, tid);
        if (tk) score += (tid.toLowerCase() === q ? 50 : 0) + hitPts(tk.title.toLowerCase(), 18, 5);
      }
      for (const e of b.entries) if (e.supersededBySeq === undefined) score += hitPts(e.note.toLowerCase(), 15, 4);
    }
    if (score > 0) scored.push({ board: b, score: score + (b.status === "active" ? 3 : 0) + (b.originConversationId === convId ? 2 : 0) });
  }
  scored.sort((a, b) => b.score - a.score || b.board.lastEntryAt - a.board.lastEntryAt || a.board.id.localeCompare(b.board.id));
  return scored.slice(0, 5).map(({ board: b }) => redactCredentialData(compact({
    id: b.id, title: b.title, goal: b.goal, status: b.status, projectId: b.projectId,
    ticketCount: b.ticketIds.length, latestNote: latestNote(b)?.note.slice(0, 120), lastEntryAt: b.lastEntryAt,
  }) as P.TaskBoardSearchMatch, redact));
}

export function readTaskBoard(st: St, projs: Projs, sets: Sets, convId: number, boardId: string, redact: Redact): Record<string, unknown> {
  const sc = resolveBoardCallerScope(st, projs, sets, convId);
  const b = requireBoard(S.ownRecordValue(st?.boards, boardId.trim()), boardId, sc, st, projs);
  const tickets = b.ticketIds.map((id) => S.ownRecordValue(st?.tickets, id)).filter((t): t is P.TicketRecord => Boolean(t)).slice(-12).map((t) => compact({
    id: t.id, title: t.title, role: t.role, status: t.status,
    pendingWorkspaceApply: S.hasPendingWorkspaceApply(t) && !isStagedDraft(t) ? true : undefined,
    stagedDraft: isStagedDraft(t) || undefined, reviewTicketId: t.reviewTicketId,
  }));
  const payload = redactCredentialData(compact({
    id: b.id, title: b.title, goal: b.goal, status: b.status, projectId: b.projectId,
    entries: b.entries.map((e) => ({ ...e })), tickets, lastEntryAt: b.lastEntryAt,
  }), redact);
  return JSON.stringify(payload).length <= 6_000 ? payload : { ...payload, entries: payload.entries.slice(-8), truncated: true };
}

function entryLine(e: Readonly<P.TaskBoardEntry>, redact: Redact) {
  const parts = [`- [#${e.seq} ${e.kind}${e.ticketId ? ` · ${e.ticketId}` : ""}] ${cleanText(e.note, redact, 320)}`];
  if (e.mergedPaths?.length) parts.push(`(merged: ${e.mergedPaths.slice(0, 6).join(", ")})`);
  else if (e.stagedPaths?.length) parts.push(`(unmerged staged: ${e.stagedPaths.slice(0, 6).join(", ")})`);
  if (e.artifactRefs?.length) parts.push(`[artifacts: ${e.artifactRefs.slice(0, 3).join(", ")}]`);
  return parts.join(" ");
}

export function workerBoardContext(st: St, projs: Projs, ticket: Readonly<P.TicketRecord>, redact: Redact) {
  const board = S.ownRecordValue(st?.boards, ticket.boardId);
  if (!board || board.projectId !== ticket.projectId || !board.ticketIds.includes(ticket.id)
    || unavailable(board, st, projs) || !matchesWorkerProjectGrant(projs, ticket)) return;
  const sc = resolveBoardCallerScope(st, projs, undefined, ticket.originConversationId ?? Number(ROOT_CONVERSATION_ID));
  if (!ticketDiscussionAllows(ticket, sc, st) || !boardDiscussionAllows(board, sc, st)
    || (board.projectId && scoped(sc.currentTopic) && !workspaceProjectAllowed(sc.currentTopic, S.ownRecordValue(projs?.projects, board.projectId)))) return;
  return formatTaskBoardWorkerContext(board, redact);
}

export function formatTaskBoardWorkerContext(b: Readonly<P.TaskBoardRecord> | undefined, redact: Redact = (v) => v): string | undefined {
  if (!b) return undefined;
  const active = b.entries.filter((e) => e.supersededBySeq === undefined);
  const header = [
    `## Verified Task Board Context (${b.id}: ${cleanText(b.title, redact, 60)})`,
    `Mission Goal: ${cleanText(b.goal, redact, 240)}`,
    "Verified by coordinator as background context; always re-verify live workspace files and command outputs before editing or concluding.",
  ];
  if (!active.length) return header.join("\n");
  let used = header.join("\n").length + 40;
  const isRule = (e: P.TaskBoardEntry) => e.kind === "constraint" || e.kind === "decision";
  const chosen = new Set<number>();
  for (const e of [...active.filter(isRule), ...active.filter((x) => !isRule(x))].reverse()) {
    const line = entryLine(e, redact);
    if (used + line.length + 1 <= MAX_TASK_BOARD_WORKER_CONTEXT_CHARS) {
      chosen.add(e.seq);
      used += line.length + 1;
    }
  }
  const sel = active.filter((e) => chosen.has(e.seq));
  const omitted = active.length - sel.length;
  const text = [...header, ...(omitted > 0 ? [`(${omitted} older verified board entries omitted)`] : []), ...sel.map((e) => entryLine(e, redact))].join("\n");
  return cap(text, MAX_TASK_BOARD_WORKER_CONTEXT_CHARS);
}

export function formatRecentWorkTaskBoardsSection(st: St, projs: Projs, sets: Sets, convId: number, maxChars = RECENT_WORK_BOARD_BUDGET_CHARS): string | undefined {
  const sc = resolveBoardCallerScope(st, projs, sets, convId);
  if (sc.isActiveSettings || sc.missingProject) return undefined;
  const eligible = Object.values(st?.boards ?? {}).filter((b) => {
    if (b.status !== "active" || !canAccessTaskBoard(b, sc, st, projs)) return false;
    const origin = S.ownRecordValue(st?.topics, b.originTopicId);
    return !(origin?.archived && origin.id !== sc.currentTopic?.id && !hasActiveTicket(st, b));
  });
  if (!eligible.length) return undefined;
  const rank = (b: P.TaskBoardRecord) => (sameConvOrTopic(b.originConversationId, b.originTopicId, convId, sc.currentTopic?.id) ? 0 : 1);
  eligible.sort((a, b) => rank(a) - rank(b) || b.lastEntryAt - a.lastEntryAt || a.id.localeCompare(b.id));
  const lines = ["### Active Task Boards"];
  let used = lines[0]!.length;
  for (const b of eligible.slice(0, 4)) {
    const note = latestNote(b)?.note.replace(/\s+/g, " ").trim().slice(0, 48);
    const line = cap(`* ${b.id} · ${b.title.replace(/\s+/g, " ").trim().slice(0, 36)} · ${b.ticketIds.length}t${note ? ` · ${note}` : ""}`, 96);
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length > 1 ? lines.join("\n") : undefined;
}

export function resolveReplyTaskAnchor(entries: readonly EntryRecord[], replyId: number | undefined, st: St, projs: Projs, sets: Sets, convId: number): string | undefined {
  if (replyId === undefined || !Number.isFinite(replyId)) return undefined;
  const idx = entries.findIndex((e) => Number(e.id) === replyId);
  if (idx < 0) return undefined;
  let tid: string | undefined;
  for (let i = idx; i >= Math.max(0, idx - 6); i--) {
    const e = entries[i]!;
    if (i < idx && S.isRecoveryInputBoundary(e)) break;
    const msg = ToolResultEntry.is(e) ? e.model?.[0] : undefined;
    if (msg?.role !== "toolResult" || msg.toolName !== "kulo_dispatch") continue;
    const tb = msg.content.find((c): c is { type: "text"; text: string } => c.type === "text");
    if (!tb) continue;
    try {
      const parsed = JSON.parse(tb.text) as { ticket?: { id?: unknown } };
      if (typeof parsed?.ticket?.id === "string" && parsed.ticket.id.trim()) {
        tid = parsed.ticket.id.trim();
        break;
      }
    } catch { /* ignore */ }
  }
  const t = S.ownRecordValue(st?.tickets, tid);
  if (!t) return undefined;
  const sc = resolveBoardCallerScope(st, projs, sets, convId);
  if (!canAccessTicketInScope(t, sc, st, projs)) return undefined;
  const b = S.ownRecordValue(st?.boards, t.boardId);
  return b && canAccessTaskBoard(b, sc, st, projs) ? `[Linked Task: ${t.id} | Board: ${b.id} "${b.title}"]` : `[Linked Task: ${t.id}]`;
}

function recentTicketLines(t: P.TicketRecord) {
  if (t.status === "stopped") {
    const note = !t.finalRelay && t.stoppedReason ? ` · ${clip(t.stoppedReason, 80)}` : "";
    return `- ${clip(t.id, 48)} · stopped${note}`;
  }
  const lines = [`- ${clip(t.id, 48)} · ${clip(t.title, 48)} · ${RW_STATUS[t.status]}`];
  const wait = t.waiting?.detail ?? t.latestReport?.question ?? (t.latestReport?.state === "blocked" ? t.latestReport.summary : undefined);
  if (wait && (t.status === "waiting" || t.status === "blocked" || t.status === "pausing")) lines.push(`  Waiting: ${clip(wait, 80)}`);
  else if (RESULTS.has(t.status) && t.latestReport?.summary) lines.push(`  Report: ${clip(t.latestReport.summary, 80)}`);
  if (t.goal && t.goal.trim() !== t.title.trim()) lines.push(`  Goal: ${clip(t.goal, 60)}`);
  return cap(lines.join("\n"), 200);
}

export function buildRecentWorkSnapshot(input: {
  state: St; projects: Projs; settings?: Sets; conversationId: number; enabled?: boolean;
}): P.RecentWorkSnapshot {
  const { state: st, projects: projs, settings: sets, conversationId: cid } = input;
  const caller = resolveBoardCallerScope(st, projs, sets, cid);
  const rawTopic = S.ownRecordValue(st?.topics, S.ownRecordValue(st?.conversationToTopic, String(cid)));
  const scope = compact({ topicId: caller.topicId, projectId: caller.currentProject?.id });
  if (input.enabled === false || (!S.isOrchestratorConversation(cid, st) && !caller.isActiveSettings) || rawTopic?.deletedAt !== undefined) {
    return { enabled: false, content: "", revision: "disabled", ...scope };
  }
  const isGlobal = caller.isActiveSettings || caller.isGlobalChatScope;
  const curTid = caller.currentTopic?.id, curPid = caller.currentProject?.id;
  const tickets = Object.values(st?.tickets ?? {}).filter((t) => {
    if (t.status === "closed" || caller.missingProject || isSettingsTopicDeleted(t.originTopicId, sets)) return false;
    if (!ticketDiscussionAllows(t, caller, st)) return false;
    if (st && (pendingTicketResult(t) || (t.status !== "stopped" && ticketResultReview({ state: st, projects: projs, settings: sets }, t)))) return false;
    const origin = S.ownRecordValue(st?.topics, t.originTopicId);
    if (origin?.deletedAt !== undefined || (origin?.archived && !ACTIVE.has(t.status) && origin.id !== curTid)) return false;
    if (t.projectId && S.ownRecordValue(projs?.projects, t.projectId)?.deletedAt !== undefined) return false;
    if (curPid) return t.projectId ? t.projectId === curPid : (sameConvOrTopic(t.originConversationId, t.originTopicId, cid, curTid) || origin?.projectId === curPid);
    return isGlobal || sameConvOrTopic(t.originConversationId, t.originTopicId, cid, curTid);
  });
  const rank = (t: P.TicketRecord) => (sameConvOrTopic(t.originConversationId, t.originTopicId, cid, curTid) ? 0 : 1);
  const at = (t: P.TicketRecord) => (RESULTS.has(t.status) ? t.latestReport?.at ?? t.completedAt ?? t.createdAt : t.createdAt);
  const sel = [...tickets].sort((a, b) => RW_PRIO[a.status] - RW_PRIO[b.status] || rank(a) - rank(b) || at(b) - at(a) || a.id.localeCompare(b.id)).slice(0, RECENT_WORK_TICKET_LIMIT);
  const lines = [
    "## Recent Work", RW_NOTE,
    ...(caller.missingProject ? ["The directory linked to this conversation is unavailable. Confirm the target directory with the user before continuing."] : []),
    ...(sel.length ? sel.map(recentTicketLines) : ["No active or recent tickets in scope."]),
    ...(tickets.length > sel.length ? [`${tickets.length - sel.length} additional ticket(s) in scope; inspect via kulo_status.`] : []),
  ];
  const ticketContent = cap(lines.join("\n\n"), 1150);
  const boards = formatRecentWorkTaskBoardsSection(st, projs, sets, cid, RECENT_WORK_BOARD_BUDGET_CHARS);
  const content = cap(boards ? `${ticketContent}\n\n${boards}` : ticketContent, RECENT_WORK_LIMIT);
  return { enabled: true, content, revision: sha256Hex(content), ...scope };
}
