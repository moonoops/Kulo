import type { EntryId, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloUserEntry } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";
import { readWorkspaceRequest } from "./workspace-assignment-intent.js";

const workQuestion = /进度|进展|做到哪|做得|完成|做完|任务|工单|工作|交付|处理完|执行|设计|方案|报告|状态|\b(?:status|task|work|done|progress|job|report|going)\b/iu;
type Result = { member: string; title: string; updatedAt: number; status: P.TicketStatus; summary?: string };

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
    || String(entry.data.requestId ?? "").startsWith("kulo:") || !workQuestion.test(entry.data.text)) return;
  const request = readWorkspaceRequest(entry.data.text, Object.values(st.workspaceAgents), false);
  if (!request.asks || request.voidCommand || request.memory || !workQuestion.test(request.text)) return;
  const names = new Set(request.tokens.map(m => m.id).filter(id => id !== "kulo" && id !== "*"));
  if (!names.size || (await tx.doc(BuiltinMemoryDoc)).unverifiedReplica) return;
  const scope = await ticketReviewScope(tx);
  const personal = await tx.doc(PersonalityDoc);
  const matches = Object.values(st.tickets).filter(t => t.memberExecution?.version === 1 && t.originConversationId !== cid
    && (!taskId || taskId === t.id) && names.has(t.memberExecution.memberId)).sort((a, b) => b.updatedAt - a.updatedAt);
  const out: Result[] = [];
  for (const ticket of matches) {
    const member = st.workspaceAgents[ticket.memberExecution!.memberId];
    if (!member || !ticket.delegation || ticketResultReview(scope, ticket) || pendingTicketResult(ticket)) continue;
    if (ticket.finalRelay ? !await isWorkerRelayCommitted(tx, ticket.id, ticket.finalRelay.key)
      : !await isWorkerRelayOriginCurrent(tx, ticket)) continue;
    const forgotten = forgottenForScope(personal, ticket.projectId);
    const clean = (raw: string, max: number) => {
      const text = redact(P.redactSecrets(P.redactSensitiveText(raw))).replace(/\s+/g, " ").trim();
      if (!isSafeMemoryText(text) || isSuspiciousMemoryInstruction(text) || findMatchingForgottenTerm(text, forgotten)) return;
      return text.slice(0, max);
    };
    const title = clean(ticket.title, 70);
    if (!title) continue;
    const summary = ticket.finalRelay && ticket.latestReport ? clean(ticket.latestReport.summary, 180) : undefined;
    out.push(compact({ member: member.name, title, status: ticket.status, updatedAt: ticket.updatedAt, summary }));
    if (out.length === 5) break;
  }
  return out;
}
