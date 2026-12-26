import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { KuloConnections } from "./connections.js";
import { KuloHttpError } from "./core/errors.js";
import type { KuloDurableState } from "./state.js";

type State = Readonly<KuloDurableState> | undefined;
type Member = Readonly<NonNullable<P.TicketRecord["memberExecution"]>>;
type Manager = Pick<KuloConnections, "getConnectionRecord">;

// A chat's tool transport (including ACP main_brain) says nothing about its
// speaker. Match the actual live conversation and its stored member instead.
export function connectionSpeaker(st: State, cid: number, voice = false) {
  const key = String(cid), tid = st?.conversationToTopic?.[key];
  if (st?.conversationToTicket?.[key] || st?.conversationToSubagent?.[key]) return;
  const topic = tid && st?.topics?.[tid];
  if (!topic) return !tid && cid === Number(ROOT_CONVERSATION_ID) && !st?.topics?.root ? "kulo" : undefined;
  if (topic.id !== tid || topic.conversationId !== cid || topic.archived || topic.archivedFromRoot || topic.deletedAt != null) return;
  const scope = topic.collaboration;
  if (scope?.enabled === false) return;
  const actor = !scope ? "kulo" : scope.kind === "direct" ? scope.members.length === 1 ? scope.members[0] : undefined
    : voice ? scope.adminId ?? (scope.members.length === 1 ? scope.members[0] : undefined)
    : st?.workspaceReplies?.[key]?.author.id ?? (scope.members.length === 1 ? scope.members[0] : undefined);
  if (!actor || (scope && !scope.members.includes(actor))) return;
  const agent = st?.workspaceAgents?.[actor];
  if (actor === "kulo") {
    if (agent && (agent.id !== "kulo" || agent.topicId !== "root" || agent.enabled === false)) return;
    const mb = topic.assistant?.mainBrain ?? agent?.assistant?.mainBrain;
    if (mb && !P.isKuloMainBrainProvider(mb.provider)) return;
    return actor;
  }
  if (agent?.id !== actor || agent.enabled === false) return;
  const direct = st?.topics?.[agent.topicId];
  if (!direct || direct.deletedAt != null || direct.archived || direct.collaboration?.kind !== "direct" ||
    direct.collaboration.members.length !== 1 || direct.collaboration.members[0] !== actor ||
    (scope?.kind === "direct" && direct.id !== topic.id)) return;
  return actor;
}

export function privateConnectionChat(st: State, cid: number, voice = false) {
  const speaker = connectionSpeaker(st, cid, voice);
  if (speaker !== "kulo" && speaker !== "orchestrator") return false;
  const tid = st?.conversationToTopic?.[String(cid)], topic = tid ? st?.topics?.[tid] : undefined;
  // A shared transcript is readable by every invited member. Do not place
  // private tool outputs or account labels directly in that transcript.
  return !topic?.collaboration || topic.collaboration.members.length === 1;
}

// Member execution must also pass the durable grant / binding checks at the
// call site. No implicit inheritance via subagents, legacy roles or previews.
export function privateConnectionExecutor(m?: Member) {
  return !!m && m.version === 1 && m.mode === "self" && m.memberId === "kulo" && m.authorId === "kulo" && !m.previewOnly &&
    !!m.grantKey && (!m.assistant.mainBrain || P.isKuloMainBrainProvider(m.assistant.mainBrain.provider));
}

export function editableInformation(record: P.ConnectionRecordView | undefined) {
  return record?.category === "information" && record.canReadInformation === true;
}

export function connectionPermitted(record: P.ConnectionRecordView, privileged: boolean, grantedInformation = false) {
  if (privileged) return true;
  if (record.category === "information") return grantedInformation && record.canReadInformation === true;
  return record.allAgentsAvailable === true;
}

export function requireAllowedConnection(manager: Manager, id: string, privileged: boolean, grantedInformation = false) {
  const rec = manager.getConnectionRecord(id);
  if (!rec || !connectionPermitted(rec, privileged, grantedInformation)) {
    throw Object.assign(new KuloHttpError(404, "connection_not_found", "此连接不可用或不存在。"), { connectionId: id });
  }
  return rec;
}

/** Validate the complete requested grant, never silently narrow it. */
export function assignmentConnections(manager: Manager, ids: readonly string[], m: Member | undefined,
  expected?: Readonly<Record<string, number>>, privilegedOrigin = true) {
  if (ids.length && m?.previewOnly) throw new KuloHttpError(403, "connection_access_denied", "预览任务不能使用连接。");
  return Object.fromEntries(ids.map(id => {
    const record = requireAllowedConnection(manager, id, privilegedOrigin && privateConnectionExecutor(m), privilegedOrigin);
    if (expected && record.revision !== expected[id]) throw new KuloHttpError(403, "connection_access_revoked", "任务连接权限已变更。");
    return [id, record.revision];
  }));
}

// Reconciliation invalidates the running worker before it parks. Only the
// one transition recorded on that specific wait may advance its epoch.
export function currentConnectionRequest(t: Readonly<P.TicketRecord>, req: P.ConnectionAccessRequest) {
  const wait = t.waiting;
  return t.id === req.ticketId && t.workerConversationId === req.conversationId && wait?.reason === "connection" &&
    wait.waitToken === req.id && (t.runEpoch === req.runEpoch || (t.status === "waiting" &&
      wait.connectionRequestEpoch === req.runEpoch && t.runEpoch === req.runEpoch + 1));
}

/** For deciding which tools/session to send to a worker. Actual access still
 * requires a running, bound, authorized ticket and a fresh use-time check. */
export function liveTicketConnections(manager: Manager, t: Readonly<P.TicketRecord>) {
  const m = t.memberExecution;
  if (!m || m.previewOnly || t.parentTicketId || !t.delegation || m.memberId !== t.agentAssignment?.agentId || m.memberId !== t.role) return [];
  return (t.connectionIds ?? []).filter(id => {
    const record = manager.getConnectionRecord(id);
    return record && record.revision === t.connectionRevisions?.[id] && connectionPermitted(record, privateConnectionExecutor(m), true);
  });
}
