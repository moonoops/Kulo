import type { Tx } from "@earendil-works/pi-durable";
import { escapeUntrustedText, type TicketRecord } from "@kulo/protocol";
import { describeAssignment, acknowledgeMembers, memberDecision, assignmentWork, executionRouteCurrent, hasCurrentReceipt, hasUserStop, userStoppedAssignment } from "./execution-wait-guard.js";
import { currentResultInputs } from "./execution-context-grant.js";
import { hasAssignmentPublication } from "./assignment-receipts.js";
import { publishAssignment } from "./assignment-publication.js";
import type { KuloUploadStore } from "./uploads.js";
import { KuloProjectsDoc } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { resolveWorkerRelayOrigin, workerRelayKey } from "./scheduler-relay.js";
import * as S from "./state.js";
import { requeueTicketRunInTx } from "./ticket-dispatch.js";
import { admitTicketStopInTx } from "./ticket-stop-admission.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";

type Ticket = Readonly<TicketRecord>;
type State = S.KuloDurableState;
export type MemberWake = {
  workerTask: ReturnType<typeof createWorkerTicketTask>;
  online: (ticket: Ticket) => boolean;
};

/** Recheck before slot acquisition as well as immediately before work. A
 * conflict must become an explicit blocked result, not a permanent queue. */
export function executionStartBlock(st: Readonly<State>, t: Ticket) {
  if (!executionRouteCurrent(st, t)) return "任务身份、来源或分工版本已变化，请核对后继续。";
  const r = t.executionRoute;
  if (r?.kind !== "assignment") return;
  const owner = st.tickets[r.parentId]!;
  if (!S.isTicketUnfinished(owner)) return "原执行任务已结束。";
  if (S.executionWriteConflict(st, owner, t)) return "成员与已有执行共用写入目录、浏览器或设备。请改为只读检查，或选择独立的执行环境。";
}

function needsReview(child: Ticket) {
  const r = child.executionRoute;
  return r?.kind === "assignment" && (!hasCurrentReceipt(child)
    || (r.receipt?.deliveredAt === undefined && !r.accepted));
}

/** A worker's own block or failure takes precedence over yielding to children.
 * Uncertain runs and unsigned user questions also require an explicit decision. */
export function shouldParkForMembers(st: Readonly<State>, t: Ticket) {
  const wait = t.waiting;
  if (t.executionRoute?.kind !== "own" || !executionRouteCurrent(st, t) ||
      t.externalExecution?.uncertainReason || t.latestReport?.state === "blocked" || t.latestReport?.state === "failed" ||
      wait && (wait.cardId || wait.requestId || wait.waitToken || wait.reason !== "members")) return false;
  const { remaining, stopped } = assignmentWork(st, t);
  return remaining.some(needsReview) || stopped.some(c => !c.userStop?.ownerNotifiedAt);
}

export function incompleteAssignment(st: Readonly<State>, t: Ticket) {
  const owner = t.executionRoute;
  if (owner?.kind !== "own" || !executionRouteCurrent(st, t)) return;
  const accepted = new Set<string>();
  const { remaining, stopped, required } = assignmentWork(st, t);
  if (!remaining.length && stopped.length && !required.length) return "用户已停止本轮全部成员工作。";
  for (const child of remaining) {
    const r = child.executionRoute;
    if (r?.kind !== "assignment" || !executionRouteCurrent(st, child) || !isVerificationAcceptedForCurrentTicket(child)
        || !r.receipt || !hasCurrentReceipt(child) || r.receipt.key !== workerRelayKey(child) || r.accepted?.runEpoch !== child.runEpoch
        || r.accepted.key !== r.receipt.key) return "成员提交的当前成果尚未通过验收，任务还没有完成。";
    if (!currentResultInputs(st, child, workerRelayKey)) return "上游成果版本已改变，请复核使用旧版本的成员交付。";
    if (r.delivery && !hasAssignmentPublication(child)) return "成员已验收但尚未发表，请核对原群授权并用 deliver(task_id) 补交。";
    accepted.add(child.memberExecution!.memberId);
  }
  if (required.some(id => !accepted.has(id))) return "指定成员的工作尚未完成并通过验收。";
}

function blockWake(t: TicketRecord, now: number, detail: string): undefined {
  t.waiting = { reason: "user", since: now, detail };
  t.latestReport = { state: "blocked", summary: detail, question: detail, at: now };
  if (t.executionRoute?.kind === "own") delete t.executionRoute.waitForMembers;
  t.updatedAt = now;
}

/** Parking, a receipt and a user stop can arrive in any order. The transaction
 * observing actionable work owns the only wake or retirement. */
async function wakeForDecision(tx: Tx, st: State, owner: TicketRecord, wake: MemberWake, now: number): Promise<string | undefined> {
  const route = owner.executionRoute;
  if (owner.status !== "waiting" || owner.waiting?.reason !== "members" || owner.activeTaskId !== undefined
      || owner.waiting.cardId || owner.waiting.requestId || owner.waiting.waitToken
      || route?.kind !== "own" || !route.waitForMembers || !executionRouteCurrent(st, owner)) return;
  if (owner.externalExecution?.uncertainReason) {
    return blockWake(owner, now, "上次执行结果尚未核实。请先检查原会话，再决定是否继续。");
  }
  const { remaining, stopped, required } = assignmentWork(st, owner);
  if (remaining.some(child => child.status === "stopped")) {
    return blockWake(owner, now, "成员工作已停止。请确认是否调整分工后继续。");
  }
  if (remaining.some(child => !executionRouteCurrent(st, child))) {
    return blockWake(owner, now, "成员的任务来源或分工版本已变化，请核对后继续。");
  }
  const { arrivals, actionable, pending } = memberDecision(remaining, route.reviewIds);
  if (!actionable) return;
  if (!arrivals.length && !stopped.some(c => !c.userStop?.ownerNotifiedAt)) return;
  if (!remaining.length && !required.length) {
    if (S.hasPendingWorkspaceApply(owner) || owner.externalExecution?.pendingPermissions?.length ||
        owner.externalExecution?.pendingClarifications?.length) {
      return blockWake(owner, now, "用户已停止全部成员工作。原任务仍有待确认的操作，请先核对。");
    }
    // The owner's worker already parked and released its slot. Seal it like
    // any other stop and hand the durable cleanup to the committing caller.
    delete owner.latestReport;
    await admitTicketStopInTx(tx, { ticketId: owner.id, reason: "用户已停止本轮全部成员工作。", derivedFromUserStops: true });
    return owner.id;
  }
  if (!await resolveWorkerRelayOrigin(tx, owner)) {
    return blockWake(owner, now, "原会话或成员的访问权限已变化，未自动恢复任务。请核对授权。");
  }
  if (owner.projectId && S.ownRecordValue((await tx.doc(KuloProjectsDoc)).checkpointRestores, owner.projectId)) {
    return blockWake(owner, now, "工作目录正在恢复，请确认恢复完成后继续验收。");
  }
  const refs = remaining.map(t => ({ ...describeAssignment(t), newly_received: arrivals.includes(t) }));
  const cancelled = stopped.map(t => ({ task_id: t.id, member_id: t.role, name: t.memberExecution!.name }));
  const prompt = [
    owner.resumePrompt,
    stopped.length && "用户已主动停止以下分工。停止不算异常，无需等待、补派、重试、验收或排名。只处理其余分工，已发生的外部操作不得重放。以下仅为任务标识：",
    stopped.length && escapeUntrustedText(JSON.stringify(cancelled)),
    arrivals.length && "成员工作已有回执。用 kulo_work 的 inspect 核对每项成果和证据，只补查缺口或矛盾。用 revise 指出具体问题，或用 accept 验收。已公开的原件勿重发，内部材料勿公开。只处理当前回执，未到的分工继续等待。",
    escapeUntrustedText(JSON.stringify({ tasks: refs, pending: pending.length, previous_notices: route.notices && Object.values(route.notices).map(n => n.text) })),
    "根据实际进度判断是否需要告知。若接下来仍需长时间核验或整合，可在本来要用的首次 status 或 inspect 中附一句 notice，说明已确认的进展与下一步。很快能答、已说明本阶段、用户要求静默时省略。不要为告知单独查询。",
    !arrivals.length && "用 kulo_work 的 members 和 status 核对剩余指定分工，按原要求继续或汇总已验收成果。",
  ].filter(Boolean).join("\n");
  await requeueTicketRunInTx(tx, st, owner, {
    workerTask: wake.workerTask, prompt, attachmentIds: owner.resumeAttachmentIds, devicesOnline: wake.online(owner),
    cleanupPending: !!owner.cleanupPending, summary: arrivals.length ? "成员已回复，等待验收。" : "用户已调整本轮分工。", now,
  });
  // The task and prompt (or its durable offline wake) now own these receipts.
  if (owner.waiting?.reason === "members") return;
  delete route.waitForMembers;
  delete route.reviewIds;
  acknowledgeMembers(arrivals, stopped, now);
}

export async function parkForMembers(tx: Tx, st: State, owner: TicketRecord, wake: MemberWake, now: number) {
  const route = owner.executionRoute;
  if (route?.kind !== "own") return;
  route.waitForMembers = true;
  if (owner.deliveryClaim === "inline_waiting") owner.deliveryClaim = "escalated";
  S.transitionTicketStatus(owner, "waiting", now);
  owner.waiting = { reason: "members", since: now, detail: "等待成员完成分工。" };
  owner.latestReport = { state: "progress", summary: owner.waiting.detail!, at: now };
  delete owner.activeTaskId;
  delete owner.finalRelayPending;
  S.releaseSlot(st, owner.id, { releaseWrite: !S.hasPendingWorkspaceApply(owner) });
  return wakeForDecision(tx, st, owner, wake, now);
}

/** A user stop is a decision, never a member receipt. */
export async function onUserStoppedAssignment(tx: Tx, st: State, child: TicketRecord, wake: MemberWake, now: number): Promise<string | undefined> {
  const r = child.executionRoute;
  if (r?.kind !== "assignment" || !userStoppedAssignment(st, child)) return;
  return wakeForDecision(tx, st, st.tickets[r.parentId]!, wake, now);
}

/** The original conversation remains the authority root, never the recipient
 * of a member report. Only store its immutable reference on the assignment. */
export async function receiveMemberReport(tx: Tx, st: State, child: TicketRecord, wake: MemberWake, now: number,
  uploads?: KuloUploadStore, redact?: (s: string) => string, known?: readonly string[]) {
  const r = child.executionRoute;
  if (hasUserStop(child)) return;
  delete child.finalRelay;
  delete child.finalRelayPending;
  delete child.inlineResult;
  delete child.deliveryClaim;
  if (r?.kind !== "assignment" || r.version !== 1 || hasCurrentReceipt(child)) return;
  r.receipt = { runEpoch: child.runEpoch, key: workerRelayKey(child), receivedAt: now };
  delete r.accepted;
  delete r.deliveryError;
  const owner = S.ownRecordValue(st.tickets, r.parentId);
  if (!owner || owner.runEpoch !== r.parentEpoch || owner.executionRoute?.kind !== "own"
      || owner.executionRoute.revision !== r.revision || child.originConversationId !== owner.originConversationId
      || child.originTopicId !== owner.originTopicId) return;
  if (uploads && r.delivery === "on_ready" && child.status === "ready")
    await publishAssignment(tx, st, owner, child, uploads, now, redact, known);
  await wakeForDecision(tx, st, owner, wake, now);
}
