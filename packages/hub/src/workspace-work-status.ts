import type { EntryId, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { isNativeConversationTicketRelayCurrentInTx } from "./assistant-ticket-access.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import { executionHistoryInTx } from "./execution-history.js";
import { executionHistoryQuestion } from "./execution-history-question.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { bindingKey } from "./main-brain-state.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { findMatchingForgottenTerm } from "./personality.js";
import {
  evaluateCrossAgentWorkAuthority, isAutomaticScheduleTurnEntry, resolveScheduleCallerFromState,
} from "./schedule-authority.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope, type TicketReviewScope } from "./ticket-review.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import {
  ensureWorkHandoffState, findTicketWorkGrant, resolveTicketControlConversationInTx, WorkHandoffDoc,
} from "./work-handoff-mailbox.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";
import { readWorkspaceRequest } from "./workspace-assignment-intent.js";

const workQuestion = /进度|进展|做到哪|做得|完成|做完|未完成|没做完|在跑|进行中|待办|任务|工单|工作|交付|处理完|执行|设计|方案|报告|状态|\b(?:status|tasks?|work|done|progress|jobs?|report|going|running|unfinished|pending)\b/iu;
const genericWorkInquiry = /(?:(?:有哪些|有什么|还有什么|还有哪些|多少|几个).{0,16}(?:任务|工单|工作|事项|活|委托)|(?:任务|工单|工作|大家|各位|各成员|手头|目前|现在|当前).{0,14}(?:在跑|运行中|进行中|未完成|没做完|没完成|待办|做到哪|进展|进度|状态|情况|怎么样|如何)|(?:查|看)(?:一下|下|看)?.{0,12}(?:任务|工单|工作|进度|进展|状态)|\b(?:what|which|any|check|show|list)\b.{0,24}\b(?:tasks?|jobs?|work|tickets?|in progress|running|unfinished|pending)\b|\bhow\b.{0,20}\b(?:everyone|work|tasks?|jobs?|progress)\b)/iu;

type Result = { member: string; title: string; updatedAt: number; status: P.TicketStatus; summary?: string };

function collectValidKuloSharedProjects(scope: TicketReviewScope): string[] {
  const out = new Set<string>();
  const projects = scope.projects?.projects ?? {};
  for (const tp of Object.values(scope.state.topics ?? {})) {
    const pid = tp?.projectId;
    if (!pid || tp.deletedAt !== undefined || tp.archived) continue;
    const proj = projects[pid];
    if (!proj || proj.deletedAt !== undefined || proj.dataPolicy !== undefined || proj.requiresAuthorization
      || !P.matchesTopicDirectory(tp, pid, proj.grantRevision)) continue;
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
  const originTopicId = ticket.originTopicId ?? (ticket.originConversationId !== undefined
    ? st.conversationToTopic?.[String(ticket.originConversationId)]
    : undefined) ?? "root";
  if (originTopicId === "root" || ticket.originConversationId === cid) return "kulo";
  const originTopic = st.topics?.[originTopicId];
  if (!originTopic || originTopic.deletedAt !== undefined || originTopic.archived || originTopic.archivedFromRoot) return undefined;
  if (originTopic.collaboration?.kind === "direct") {
    return originTopic.collaboration.members.length === 1 && originTopic.collaboration.members[0] === "kulo"
      ? "kulo" : ticket.memberExecution?.authorId;
  }
  if (ticket.memberExecution?.authorId === "kulo" && (!originTopic.collaboration || originTopic.collaboration.members.includes("kulo"))) {
    return "kulo";
  }
  return ticket.memberExecution?.authorId;
}

/** Read only. This projection is never used as authority for inspection, task
 * control, attachment access or an automatic prompt. Resolve the actual user
 * entry, never a member name or query supplied by a tool. */
export async function memberWorkStatus(
  tx: Tx, cid: number, inputs: readonly number[], redact: (s: string) => string, taskId?: string, assistant?: P.TopicAssistant,
): Promise<Result[] | undefined> {
  if (inputs.length !== 1 || !Number.isSafeInteger(inputs[0]) || inputs[0]! < 1) return;
  const st = await tx.doc(KuloStateDoc);
  if (!isActiveRootConversation(cid, st) || !st.workspaceAgents || st.topics?.root?.archived) return;
  const entry = await tx.entry(inputs[0] as EntryId);
  if (!entry || entry.conversationId !== cid || !KuloUserEntry.is(entry) || typeof entry.data.text !== "string"
    || isAutomaticScheduleTurnEntry(entry) || String(entry.data.requestId ?? "").startsWith("kulo:")) return;

  const request = readWorkspaceRequest(entry.data.text, Object.values(st.workspaceAgents));
  if (request.voidCommand || request.memory || request.directives.length > 0 || request.changing || request.revoking) return;
  const question = executionHistoryQuestion(request.text);
  if (!question && !workQuestion.test(request.text)) return;

  const names = new Set(request.tokens.map((m) => m.id).filter((id) => id !== "kulo" && id !== "*"));
  const isGenericAsk = names.size === 0 && (
    genericWorkInquiry.test(request.text)
    || (request.asks && request.tokens.some((t) => t.id === "*"))
  );
  if (!question && ((!request.asks && !isGenericAsk) || (!names.size && !isGenericAsk))) return;
  if ((await tx.doc(BuiltinMemoryDoc)).unverifiedReplica) return;

  const [scope, personal, handoffDoc, asstDoc, actor] = await Promise.all([
    ticketReviewScope(tx), tx.doc(PersonalityDoc), tx.doc(WorkHandoffDoc), tx.doc(AssistantDoc),
    assistant ? Promise.resolve(assistant) : resolveConversationAssistant(tx, cid),
  ]);
  const clean = (ticket: Readonly<P.TicketRecord>, raw: string, max: number) => {
    const text = redact(P.redactSecrets(P.redactSensitiveText(raw))).replace(/\s+/g, " ").trim();
    if (!isSafeMemoryText(text) || isSuspiciousMemoryInstruction(text) ||
        findMatchingForgottenTerm(text, forgottenForScope(personal, ticket.projectId))) return;
    return text.slice(0, max);
  };
  if (question) return executionHistoryInTx(tx, scope, actor, cid, taskId, names, question, clean);
  ensureWorkHandoffState(handoffDoc);
  const sharedProjectIds = collectValidKuloSharedProjects(scope);
  const caller = {
    ...resolveScheduleCallerFromState(st, { conversationId: cid, topicId: "root", isAutomaticTurn: false }),
    sharedProjectIds,
  };

  const candidates = Object.values(st.tickets)
    .filter((t) => (!taskId || taskId === t.id) && t.status !== "closed" && !isInternalAssignment(t))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const out: Result[] = [];
  for (const ticket of candidates) {
    if (ticketResultReview(scope, ticket) || pendingTicketResult(ticket)) continue;
    const grant = findTicketWorkGrant(handoffDoc, ticket);
    const ctrl = await resolveTicketControlConversationInTx(tx, st, ticket);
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
    if (!relayReady) continue;

    // Unified native-conversation check: any same-conversation ticket rejected by `visibleAssistantTickets`
    // (after mainBrain switch, client binding drift, or uncommitted relay) MUST also be rejected here.
    if (ticket.originConversationId === cid && !ctrl.transferredOwner) {
      if (!await isNativeConversationTicketRelayCurrentInTx(tx, cid, ticket, actor, { allowUnconfiguredBareHarness: true })) {
        continue;
      }
    }

    if (names.size > 0) {
      if (ticket.memberExecution?.version !== 1 || !names.has(ticket.memberExecution.memberId)) continue;
      if (ticket.originConversationId === cid && !ctrl.transferredOwner) continue;
      const member = st.workspaceAgents[ticket.memberExecution.memberId];
      if (!member || member.enabled === false) continue;
      const hasValidKuloGrant = Boolean(grant && auth.grantValid && (auth.role === "owner" || auth.role === "supervisor") && auth.exists && auth.summary);
      if (grant || ticket.projectId || originTopic?.projectId) {
        if (grant && !auth.grantValid) continue;
        if (!auth.exists || !auth.summary) continue;
      }
      if (!hasValidKuloGrant) {
        if (!ticket.delegation) continue;
        if (ticket.originConversationId !== undefined && ticket.relayAssistant) {
          const originActor = await resolveConversationAssistant(tx, ticket.originConversationId);
          if (bindingKey(ticket.originConversationId, originActor) !== bindingKey(ticket.originConversationId, ticket.relayAssistant)) {
            continue;
          }
        }
        if (ticket.finalRelay
          ? !await isWorkerRelayCommitted(tx, ticket.id, ticket.finalRelay.key)
          : !await isWorkerRelayOriginCurrent(tx, ticket)) continue;
      }
    } else {
      if (memberId && st.workspaceAgents[memberId]?.enabled === false && !(auth.grantValid && grant?.ownerId === "kulo")) continue;
      if (grant && !auth.grantValid) continue;
      if (!auth.exists || !auth.summary) continue;
    }

    const title = clean(ticket, ticket.title, 70);
    if (!title) continue;
    const rawSummary = ticket.latestReport?.summary;
    const summary = rawSummary ? clean(ticket, rawSummary, 180) : undefined;
    const memberLabel = ticket.memberExecution
      ? (st.workspaceAgents[ticket.memberExecution.memberId]?.name ?? ticket.memberExecution.name)
      : (st.workspaceAgents.kulo?.name ?? "Kulo");
    out.push(compact({ member: memberLabel, title, status: ticket.status, updatedAt: ticket.updatedAt, summary }));
    if (out.length === 8) break;
  }
  return out;
}
