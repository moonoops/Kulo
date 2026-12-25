import type { EntryId, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import { bindingKey } from "./main-brain-state.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { findMatchingForgottenTerm } from "./personality.js";
import {
  evaluateCrossAgentWorkAuthority, isAutomaticScheduleTurnEntry, resolveScheduleCallerFromState,
  type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope, type TicketReviewScope } from "./ticket-review.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import { ensureWorkHandoffState, WorkHandoffDoc, type WorkHandoffDurableState } from "./work-handoff.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";
import { readWorkspaceRequest } from "./workspace-assignment-intent.js";

const workQuestion = /进度|进展|做到哪|做得|完成|做完|未完成|没做完|在跑|进行中|待办|任务|工单|工作|交付|处理完|执行|设计|方案|报告|状态|\b(?:status|tasks?|work|done|progress|jobs?|report|going|running|unfinished|pending)\b/iu;
const genericWorkInquiry = /(?:(?:有哪些|有什么|还有什么|还有哪些|多少|几个).{0,16}(?:任务|工单|工作|事项|活|委托)|(?:任务|工单|工作|大家|各位|各成员|手头|目前|现在|当前).{0,14}(?:在跑|运行中|进行中|未完成|没做完|没完成|待办|做到哪|进展|进度|状态|情况|怎么样|如何)|(?:查|看)(?:一下|下|看)?.{0,12}(?:任务|工单|工作|进度|进展|状态)|\b(?:what|which|any|check|show|list)\b.{0,24}\b(?:tasks?|jobs?|work|tickets?|in progress|running|unfinished|pending)\b|\bhow\b.{0,20}\b(?:everyone|work|tasks?|jobs?|progress)\b)/iu;

type Result = { member: string; title: string; updatedAt: number; status: P.TicketStatus; summary?: string };

function findGrantForTicket(
  handoffDoc: Readonly<WorkHandoffDurableState>,
  ticket: Readonly<P.TicketRecord>,
): WorkAuthorityGrant | undefined {
  return handoffDoc.grants[ticket.id]
    ?? handoffDoc.grants[`ticket:${ticket.id}`]
    ?? (ticket.originTopicId ? (handoffDoc.grants[ticket.originTopicId] ?? handoffDoc.grants[`topic:${ticket.originTopicId}`]) : undefined);
}

function collectValidKuloSharedProjects(scope: TicketReviewScope): string[] {
  const out = new Set<string>();
  const projects = scope.projects?.projects ?? {};
  for (const tp of Object.values(scope.state.topics ?? {})) {
    const pid = tp?.projectId;
    if (!pid || tp.deletedAt !== undefined || tp.archived) continue;
    const proj = projects[pid];
    if (!proj || proj.deletedAt !== undefined || proj.dataPolicy !== undefined) continue;
    if (scope.projects?.needsAuthorization?.[pid] || scope.projects?.bindings?.[pid]) continue;
    const hasKulo = tp.id === "root" || !tp.collaboration
      || (tp.collaboration.kind === "direct"
        ? tp.collaboration.members.length === 1 && tp.collaboration.members[0] === "kulo"
        : tp.collaboration.members.includes("kulo"));
    if (hasKulo) out.add(pid);
  }
  return [...out];
}

function resolveTicketDelegator(st: Readonly<KuloDurableState>, cid: number, ticket: Readonly<P.TicketRecord>): string | undefined {
  if (ticket.memberExecution?.authorId === "kulo") return "kulo";
  if (ticket.originTopicId === "root" || ticket.originConversationId === cid) return "kulo";
  const originTopic = ticket.originTopicId ? st.topics?.[ticket.originTopicId] : undefined;
  if (ticket.memberExecution?.mode === "delegated" && originTopic?.collaboration?.members.includes("kulo")) return "kulo";
  return ticket.memberExecution?.authorId;
}

/** Read only. This projection is never used as authority for inspection, task
 * control, attachment access or an automatic prompt. Resolve the actual user
 * entry, never a member name or query supplied by a tool. */
export async function memberWorkStatus(
  tx: Tx, cid: number, inputs: readonly number[], redact: (s: string) => string, taskId?: string,
): Promise<Result[] | undefined> {
  if (inputs.length !== 1 || !Number.isSafeInteger(inputs[0]) || inputs[0]! < 1) return;
  const st = await tx.doc(KuloStateDoc);
  if (!isActiveRootConversation(cid, st) || !st.workspaceAgents || st.topics?.root?.archived) return;
  const entry = await tx.entry(inputs[0] as EntryId);
  if (!entry || entry.conversationId !== cid || !KuloUserEntry.is(entry) || typeof entry.data.text !== "string"
    || isAutomaticScheduleTurnEntry(entry) || String(entry.data.requestId ?? "").startsWith("kulo:")
    || !workQuestion.test(entry.data.text)) return;

  const request = readWorkspaceRequest(entry.data.text, Object.values(st.workspaceAgents), false);
  if (request.voidCommand || request.memory || request.directives.length > 0 || request.changing || request.revoking
    || !workQuestion.test(request.text)) return;

  const names = new Set(request.tokens.map((m) => m.id).filter((id) => id !== "kulo" && id !== "*"));
  const isGenericAsk = names.size === 0 && (
    genericWorkInquiry.test(request.text)
    || (request.asks && request.tokens.some((t) => t.id === "*"))
  );
  if ((!request.asks && !isGenericAsk) || (!names.size && !isGenericAsk)) return;
  if ((await tx.doc(BuiltinMemoryDoc)).unverifiedReplica) return;

  const [scope, personal, handoffDoc, asstDoc, actor] = await Promise.all([
    ticketReviewScope(tx), tx.doc(PersonalityDoc), tx.doc(WorkHandoffDoc), tx.doc(AssistantDoc), resolveConversationAssistant(tx, cid),
  ]);
  ensureWorkHandoffState(handoffDoc);
  const sharedProjectIds = collectValidKuloSharedProjects(scope);
  const caller = {
    ...resolveScheduleCallerFromState(st, { conversationId: cid, topicId: "root", isAutomaticTurn: false }),
    sharedProjectIds,
  };

  const candidates = Object.values(st.tickets)
    .filter((t) => (!taskId || taskId === t.id) && t.status !== "closed")
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const out: Result[] = [];
  for (const ticket of candidates) {
    if (ticketResultReview(scope, ticket) || pendingTicketResult(ticket)) continue;
    const grant = findGrantForTicket(handoffDoc, ticket);
    const memberId = ticket.memberExecution?.memberId;
    const originTopicId = ticket.originTopicId ?? (ticket.originConversationId !== undefined
      ? st.conversationToTopic?.[String(ticket.originConversationId)]
      : undefined) ?? "root";
    const originTopic = originTopicId !== "root" ? st.topics?.[originTopicId] : st.topics?.root;
    if (originTopicId !== "root" && originTopic && (originTopic.deletedAt !== undefined || originTopic.archived || originTopic.archivedFromRoot)) continue;
    const validProjectId = ticket.projectId && matchesWorkerProjectGrant(scope.projects, ticket) ? ticket.projectId : null;
    const auth = evaluateCrossAgentWorkAuthority(st, asstDoc, caller, {
      targetKey: grant?.targetKey, kind: "ticket", topicId: originTopicId, projectId: validProjectId,
      ownerId: memberId ?? "kulo", delegatedById: resolveTicketDelegator(st, cid, ticket),
      directMemberId: memberId && originTopicId !== "root" && originTopic?.collaboration?.kind === "direct" ? memberId : undefined,
    }, grant);
    const relayReady = !ticket.finalRelay
      || (ticket.finalRelay.runEpoch === ticket.runEpoch && (ticket.finalRelay.state === "submitted" || ticket.finalRelay.state === "inline"));

    if (names.size > 0) {
      if (ticket.memberExecution?.version !== 1 || ticket.originConversationId === cid || !names.has(ticket.memberExecution.memberId)) continue;
      const member = st.workspaceAgents[ticket.memberExecution.memberId];
      if (!member || member.enabled === false) continue;
      const hasValidKuloGrant = Boolean(grant && auth.grantValid && (auth.role === "owner" || auth.role === "supervisor") && auth.exists && auth.summary);
      if (!hasValidKuloGrant) {
        if (grant && !auth.grantValid) continue;
        if (!ticket.delegation) continue;
        if (ticket.finalRelay
          ? (ticket.finalRelay.runEpoch !== ticket.runEpoch || !await isWorkerRelayCommitted(tx, ticket.id, ticket.finalRelay.key))
          : !await isWorkerRelayOriginCurrent(tx, ticket)) continue;
      }
    } else {
      if (memberId && st.workspaceAgents[memberId]?.enabled === false && !(auth.grantValid && grant?.ownerId === "kulo")) continue;
      if (!auth.exists || !auth.summary || !relayReady) continue;
      if (ticket.originConversationId === cid && !(grant && auth.grantValid)) {
        if (ticket.relayAssistant && bindingKey(cid, actor) !== bindingKey(cid, ticket.relayAssistant)) continue;
        if ((ticket.relayOwnerKey || ticket.delegation || ticket.relayAssistant) && (ticket.finalRelay
          ? !await isWorkerRelayCommitted(tx, ticket.id, ticket.finalRelay.key)
          : !await isWorkerRelayOriginCurrent(tx, ticket))) continue;
      }
    }

    const forgotten = forgottenForScope(personal, ticket.projectId);
    const clean = (raw: string, max: number) => {
      const text = redact(P.redactSecrets(P.redactSensitiveText(raw))).replace(/\s+/g, " ").trim();
      if (!isSafeMemoryText(text) || isSuspiciousMemoryInstruction(text) || findMatchingForgottenTerm(text, forgotten)) return;
      return text.slice(0, max);
    };
    const title = clean(ticket.title, 70);
    if (!title) continue;
    const rawSummary = ticket.latestReport?.summary;
    const summary = rawSummary && relayReady ? clean(rawSummary, 180) : undefined;
    const memberLabel = ticket.memberExecution
      ? (st.workspaceAgents[ticket.memberExecution.memberId]?.name ?? ticket.memberExecution.name)
      : (st.workspaceAgents.kulo?.name ?? "Kulo");
    out.push(compact({ member: memberLabel, title, status: ticket.status, updatedAt: ticket.updatedAt, summary }));
    if (out.length === 8) break;
  }
  return out;
}
