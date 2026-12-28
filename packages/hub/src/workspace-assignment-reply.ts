import { AssistantEntry, UserEntry, type ConversationId, type EntryId, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { ProjectError } from "./projects.js";
import type { KuloDurableState } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { readWorkspaceAuthor } from "./workspace-context.js";

export type WorkspaceQuestion = {
  ticketId: string; author: P.WorkspaceAuthor; cid: number; entryId: number; runEpoch: number; waitingSince: number; question: string; parallel?: boolean;
};
const shortAnswer = /^(?:好(?:的|啊|吧)?|行|可以|确认|没问题|同意|不同意|不行|不可[以]?|对|是的?|不是|否|不用|不需要|不要|选[择用]?\s*[^\s]+|用第[一二三四五\d]+[种个项套]|就按.{1,40}|[A-E]|第[一二三四五\d]+[种个项套]|yes|no|ok(?:ay)?|sounds good|go ahead)(?:[，,。.!！\s]|$)/iu;

function expired(): never {
  throw new ProjectError(409, "workspace_question_expired", "原问题已处理、任务已停止或成员已变更，请查看当前进度。");
}

export function verifyWorkspaceQuestion(st: Readonly<KuloDurableState>, q: WorkspaceQuestion) {
  const t = st.tickets[q.ticketId];
  const w = t?.waiting;
  const origin = t?.originConversationId;
  if (!t || !origin || !memberTicketInScope(st, t) || (q.parallel ? st.workspaceLanes?.[origin]?.groupCid : origin) !== q.cid || t.memberExecution?.mode !== "delegated"
    || t.memberExecution.scope === "private" || t.memberExecution.memberId !== q.author.id || t.runEpoch !== q.runEpoch
    || t.status !== "waiting" || t.wakePending || (w?.reason !== "user" && w?.reason !== "coordinator")
    || w.since !== q.waitingSince || w.requestId || w.cardId || w.waitToken
    || t.latestReport?.state !== "blocked" || t.latestReport.question?.trim() !== q.question) expired();
}

// A normal group answer may continue a question immediately above it. After
// another turn, only a reply to the durable message itself can do that.
export async function workspaceQuestion(
  tx: Tx, st: Readonly<KuloDurableState>, cid: ConversationId, text: string, reply?: P.ChatReplyReference,
): Promise<WorkspaceQuestion | undefined> {
  if (reply && (reply.role !== "assistant" || reply.messageId < 1)) return;
  if (!reply && (text.length > 240 || !shortAnswer.test(text.trim()) || /[@＠?？]|以后|今后|另外|顺便|改口|转交|委托|取消分工/u.test(text))) return;
  const entry = reply ? await tx.entry(reply.messageId as EntryId)
    : (await tx.scanEntries({ conversationId: cid, order: "descending" }, 24)).items
      .find(e => AssistantEntry.is(e) || KuloUserEntry.is(e) || WorkspaceReceived.is(e) || UserEntry.is(e));
  if (!entry || entry.conversationId !== cid || !AssistantEntry.is(entry)) return;
  const data = asRecord(entry.data), author = readWorkspaceAuthor(data);
  if (data?.memberUpdate !== "blocked") return;
  if (!author || typeof data.ticketId !== "string" || typeof data.runEpoch !== "number" ||
    typeof data.waitingSince !== "number" || typeof data.question !== "string") expired();
  const q = { ticketId: data.ticketId, author, cid: Number(cid), entryId: Number(entry.id), parallel: data.workspaceParallel === true,
    runEpoch: data.runEpoch, waitingSince: data.waitingSince, question: data.question };
  verifyWorkspaceQuestion(st, q);
  return q;
}
