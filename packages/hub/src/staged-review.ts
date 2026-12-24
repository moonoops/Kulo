import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { isEffectiveExternalReadOnly, type TicketRecord } from "@kulo/protocol";
import { resolveCardConfirmationDeniedInTx, type PendingActionConfirmation } from "./action-confirmations.js";
import { requestsChatAttachment } from "./attachment-request.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { stagedInfoOf } from "./ticket-card-view.js";
import { assertTicketOperationInTx } from "./ticket-review.js";
import { readWorkspaceRequest } from "./workspace-assignment-intent.js";

type Ticket = Readonly<TicketRecord>;
const card = /(?:确认|审批|授权|批准)(?:的)?卡(?:片)?|\b(?:approval|confirmation) card\b/iu;
const action = /应用(?=到|回|至|前|原|这|该|此|暂存|本次|修改|变更|改动|草稿|确认|审批|[\s,。.!?;]|$)|合并|写回|合入|\b(?:apply|applying|merge|merging|write back)\b/iu;
const preview = /(?:只|仅)(?:是|要|需|用)?(?:给我)?(?:看|预览|展示|讨论|分析|解释|供参考)|先讨论|\b(?:just discuss|discuss only|preview only)\b/iu;
const wait = /等(?:待)?我(?:的)?(?:通知|指示|要求|说|再|下令)|\bwait for (?:me|my)\b/iu;
const decline = /(?:不要|别|不用|无需|不必|不需要|禁止|暂不|拒绝|取消|先不|不再|请勿|不想)[^,。.!?;\n]{0,20}(?:申请|确认|审批|授权|卡片)|\b(?:do not|don't) (?:ask|send|show)\b/iu;
const noApply = /(?:不要|别|不再|暂不|先不|拒绝|请勿|不想)(?:再|直接|自动)?(?:应用|合并|写回)|等(?:待)?我(?:来)?(?:决定|确认|批准)|\b(?:do not|don't) (?:apply|merge)\b/iu;
const requestCard = /(?:用|通过|发给我|给我|发起|出示|发送|显示|弹出|提供|申请|请求|提交|需要|发)(?:一个|一张|个|一次)?(?:应用|修改|合并|写回|变更|改动)?(?:的)?(?:确认|审批|授权|批准)卡|(?:让|由|供)我(?:来)?(?:决定|确认|选择|批准)|\b(?:use|send|show|ask|request|give|let me decide)\b/iu;
const again = /(?:重新|再次|再|现在)(?:帮我|给我|请)?(?:申请|发起|发|提交|请求|确认|应用|合并|写回)|\b(?:request|show|send)\b.{0,48}\bagain\b/iu;

// This intent can request a decision only. It never authorizes a write.
export function stagedReviewIntent(raw: string) {
  const r = readWorkspaceRequest(raw, [], false);
  const text = r.text.trim();
  if (r.voidCommand || r.asks || r.memory || preview.test(text) || wait.test(text) || decline.test(text) ||
      /不同意|不要再|不再申请|先保留草稿|再想想|[?？]$/u.test(text)) return "hold";
  if (card.test(text) && action.test(text) && requestCard.test(text)) return "ask";
  if (noApply.test(text)) return "hold";
  if (again.test(text) && (action.test(text) || card.test(text))) return "renew";
  return "unspecified";
}

function userText(e: EntryRecord | undefined, cid: number) {
  if (!e || !KuloUserEntry.is(e) || e.conversationId !== cid || e.data.kuloContentVersion !== 1 ||
      typeof e.data.text !== "string" || e.data.text.startsWith('{"type":"kulo.ui.action"') ||
      String(e.data.requestId ?? "").startsWith("kulo:")) return;
  return e.data.text;
}

export function reviewable(t: Ticket) {
  const info = stagedInfoOf(t);
  return t.status === "ready" && !!t.projectId && !t.cleanupPending && !t.wakePending && !t.waiting &&
    !t.memberExecution?.previewOnly && !isEffectiveExternalReadOnly(t) && !t.latestReport?.readOnlyViolation &&
    !t.externalExecution?.uncertainReason && !t.externalExecution?.readOnlyViolation && info.active &&
    (!t.latestReport || t.latestReport.state === "ready");
}

async function originalRequest(tx: Tx, t: Ticket) {
  const id = t.memberExecution?.sourceEntryId, cid = t.originConversationId;
  if (!id || !cid) return;
  return userText(await tx.entry(id as EntryId), cid);
}

export async function originalReviewIntent(tx: Tx, t: Ticket) {
  const text = await originalRequest(tx, t);
  return text ? stagedReviewIntent(text) : undefined;
}

// A separate deliverable still needs the normal file tools. Never guess the
// output of a later revision from the initial request.
export async function initialMemberDelivery(tx: Tx, t: Ticket): Promise<"attachment" | "diff" | undefined> {
  if (t.memberExecution?.previewOnly || t.runEpoch !== 1 || t.parentTicketId || t.schedule) return;
  const text = await originalRequest(tx, t);
  if (!text) return;
  if (requestsChatAttachment(text)) return "attachment";
  if (t.workspaceStaging?.mode === "staged" && stagedReviewIntent(text) === "ask") return "diff";
}

export async function checkDeclinedDraft(tx: Tx, id: string, inputId?: number) {
  const t = (await tx.doc(KuloStateDoc)).tickets[id];
  const decision = t?.stagedReview;
  if (!t || !decision?.declinedAt || decision.runEpoch !== t.runEpoch) return;
  if (await freshUserRequest(tx, t, inputId, decision.declinedAt)) return;
  throw new KuloHttpError(409, "staged_review_declined", "用户已拒绝应用，草稿已保留。请等待新的用户要求。");
}

export async function requestedReviewInTx(tx: Tx, t: Ticket, key: string) {
  const cid = t.originConversationId, source = t.memberExecution?.sourceEntryId;
  if (!cid || !source || !reviewable(t) || t.schedule || t.parentTicketId || t.activeTaskId !== undefined ||
      t.latestReport?.state !== "ready" || !stagedInfoOf(t).diff?.hasChanges || t.stagedReview?.runEpoch === t.runEpoch ||
      !await isWorkerRelayCommitted(tx, t.id, key) || await originalReviewIntent(tx, t) !== "ask") return false;
  // A later instruction to wait wins over the original request.
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const recent = await tx.scanEntries({ conversationId: cid as ConversationId, minEntryId: source as EntryId }, 64, cursor);
    if (recent.items.some(e => {
      if (e.id === source) return false;
      const text = userText(e, cid);
      return text && (stagedReviewIntent(text) === "hold" || /拒绝|取消|(?:不要|别|不|暂缓)(?:再|继续)?(?:应用|合并|写回)|\b(?:cancel|stop|decline)\b/iu.test(text));
    })) return false;
    cursor = recent.next;
  } while (cursor);
  return true;
}

async function freshUserRequest(tx: Tx, t: Ticket, entryId: number | undefined, after: number) {
  const cid = t.originConversationId;
  if (!cid || !entryId || !Number.isSafeInteger(entryId) || entryId < 1) return false;
  const entry = await tx.entry(KuloUserEntry, entryId as EntryId);
  const text = userText(entry, cid);
  if (!entry || !text || typeof entry.data.createdAt !== "number" || entry.data.createdAt <= after) return false;
  const recent = await tx.scanEntries({ conversationId: cid as ConversationId }, 80);
  return recent.items.find(e => KuloUserEntry.is(e))?.id === entry.id ? text : undefined;
}

export async function requestedAgainInTx(tx: Tx, t: Ticket, entryId: number | undefined, after: number) {
  const text = await freshUserRequest(tx, t, entryId, after);
  if (!text) return false;
  const cid = t.originConversationId;
  const intent = stagedReviewIntent(text);
  if (intent !== "ask" && intent !== "renew") return false;
  const ids = text.match(/\bT-\d+\b/giu);
  if (ids) return ids.every(id => id.toUpperCase() === t.id);
  const st = await tx.doc(KuloStateDoc);
  return !Object.values(st.tickets).some(other => other.id !== t.id && other.originConversationId === cid &&
    reviewable(other) && stagedInfoOf(other).diff?.hasChanges);
}

const stale = () => new KuloHttpError(409, "staged_review_changed", "本次申请已失效，请查看最新差异后重新申请。");

export async function bindStagedReviewInTx(
  tx: Tx, expected: Ticket, request: PendingActionConfirmation, relayKey?: string,
  renewal?: { entryId: number; after: number },
) {
  const p = request.payload;
  await assertTicketOperationInTx(tx, expected, request.conversationId);
  const t = (await tx.doc(KuloStateDoc)).tickets[expected.id];
  if (!t || !reviewable(t) || p.kind !== "staged_apply" || !p.expectedDigest || t.runEpoch !== p.runEpoch ||
      t.stagedReview?.requestId !== expected.stagedReview?.requestId || t.stagedReview?.declinedAt !== expected.stagedReview?.declinedAt ||
      (relayKey && !await requestedReviewInTx(tx, t, relayKey)) ||
      (renewal && !await requestedAgainInTx(tx, t, renewal.entryId, renewal.after))) throw stale();
  t.stagedReview = { runEpoch: p.runEpoch, digest: p.expectedDigest, requestId: request.id };
  t.updatedAt = Date.now();
}

export async function submitStagedDecisionInTx(tx: Tx, request: PendingActionConfirmation, cardId: string, actionId: string) {
  const p = request.payload;
  if (p.kind !== "staged_apply") return;
  const t = (await tx.doc(KuloStateDoc)).tickets[p.ticketId];
  if (!t || request.status !== "pending" || request.cardId !== cardId || !request.actionMap[actionId] ||
      t.runEpoch !== p.runEpoch || !p.expectedDigest || !reviewable(t) ||
      (t.stagedReview && (t.stagedReview.requestId !== request.id || t.stagedReview.declinedAt || t.stagedReview.digest !== p.expectedDigest))) throw stale();
  await assertTicketOperationInTx(tx, t, request.conversationId);
  if (t.finalRelay && !await isWorkerRelayOriginCurrent(tx, t)) throw stale();
  if (request.actionMap[actionId] !== "cancel") return;
  const denied = await resolveCardConfirmationDeniedInTx(tx, cardId, actionId);
  if (denied?.id !== request.id || !denied.resolvedAt) throw stale();
  t.stagedReview = { runEpoch: p.runEpoch, digest: p.expectedDigest, requestId: request.id, declinedAt: denied.resolvedAt };
  t.updatedAt = denied.resolvedAt;
  return { settledLocally: true as const, resultSummary: "未应用，已保留草稿" };
}
