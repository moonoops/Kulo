import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { currentAssignments, executionRouteCurrent, hasCurrentReceipt } from "./execution-wait-guard.js";
import { KuloProjectsDoc } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { resolveWorkerRelayOrigin, workerRelayKey } from "./scheduler-relay.js";
import * as S from "./state.js";
import { requeueTicketRunInTx } from "./ticket-dispatch.js";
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
  return currentAssignments(st, t).some(needsReview);
}

export function incompleteAssignment(st: Readonly<State>, t: Ticket) {
  const owner = t.executionRoute;
  if (owner?.kind !== "own" || !executionRouteCurrent(st, t)) return;
  const accepted = new Set<string>();
  for (const child of currentAssignments(st, t)) {
    const r = child.executionRoute;
    if (r?.kind !== "assignment" || !executionRouteCurrent(st, child) || !isVerificationAcceptedForCurrentTicket(child)
        || !r.receipt || !hasCurrentReceipt(child) || r.receipt.key !== workerRelayKey(child) || r.accepted?.runEpoch !== child.runEpoch
        || r.accepted.key !== r.receipt.key) return "成员提交的当前成果尚未通过验收，任务还没有完成。";
    accepted.add(child.memberExecution!.memberId);
  }
  if (owner.requiredMemberIds.some(id => !accepted.has(id))) return "指定成员的工作尚未完成并通过验收。";
}

function blockWake(t: TicketRecord, now: number, detail: string) {
  t.waiting = { reason: "user", since: now, detail };
  t.latestReport = { state: "blocked", summary: detail, question: detail, at: now };
  if (t.executionRoute?.kind === "own") delete t.executionRoute.waitForMembers;
  t.updatedAt = now;
}

/** Both arrival orders pass through this transaction. No listener or timer
 * owns the wake. Only the last receipt can replace waiting with a new run. */
async function wakeWhenComplete(tx: Tx, st: State, owner: TicketRecord, wake: MemberWake, now: number) {
  const route = owner.executionRoute;
  if (owner.status !== "waiting" || owner.waiting?.reason !== "members" || owner.activeTaskId !== undefined
      || route?.kind !== "own" || !route.waitForMembers || !executionRouteCurrent(st, owner)) return;
  if (owner.externalExecution?.uncertainReason) {
    return blockWake(owner, now, "上次执行结果尚未核实。请先检查原会话，再决定是否继续。");
  }
  const children = currentAssignments(st, owner);
  if (children.some(child => child.status === "stopped")) {
    return blockWake(owner, now, "成员工作已停止。请确认是否调整分工后继续。");
  }
  if (children.some(child => !executionRouteCurrent(st, child))) {
    return blockWake(owner, now, "成员的任务来源或分工版本已变化，请核对后继续。");
  }
  if (!children.length || children.some(child => !hasCurrentReceipt(child))) return;
  const arrivals = children.filter(needsReview);
  if (!arrivals.length) return;
  if (!await resolveWorkerRelayOrigin(tx, owner)) {
    return blockWake(owner, now, "原会话或成员的访问权限已变化，未自动恢复任务。请核对授权。");
  }
  if (owner.projectId && S.ownRecordValue((await tx.doc(KuloProjectsDoc)).checkpointRestores, owner.projectId)) {
    return blockWake(owner, now, "工作目录正在恢复，请确认恢复完成后继续验收。");
  }
  const refs = arrivals.map(t => ({task_id: t.id, state: t.latestReport?.state, run_epoch: t.runEpoch}));
  const prompt = [
    owner.resumePrompt,
    "成员工作已有回执。用 kulo_work 的 inspect 核对每项成果和证据，只补查缺口或矛盾。用 revise 指出具体问题，或用 accept 验收。验收后原件自动随报告返回，勿复制或在 files 中重复提交。",
    JSON.stringify(refs),
  ].filter(Boolean).join("\n");
  await requeueTicketRunInTx(tx, st, owner, {
    workerTask: wake.workerTask, prompt, attachmentIds: owner.resumeAttachmentIds, devicesOnline: wake.online(owner),
    cleanupPending: !!owner.cleanupPending, summary: "成员已回复，等待验收。", now,
  });
  // The task and prompt (or its durable offline wake) now own these receipts.
  if (owner.waiting?.reason === "members") return;
  delete route.waitForMembers;
  for (const t of arrivals) {
    const r = t.executionRoute;
    if (r?.kind === "assignment" && r.receipt) r.receipt.deliveredAt = now;
  }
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
  await wakeWhenComplete(tx, st, owner, wake, now);
}

/** The original conversation remains the authority root, never the recipient
 * of a member report. Only store its immutable reference on the assignment. */
export async function receiveMemberReport(tx: Tx, st: State, child: TicketRecord, wake: MemberWake, now: number) {
  const r = child.executionRoute;
  delete child.finalRelay;
  delete child.finalRelayPending;
  delete child.inlineResult;
  delete child.deliveryClaim;
  if (r?.kind !== "assignment" || r.version !== 1 || hasCurrentReceipt(child)) return;
  r.receipt = { runEpoch: child.runEpoch, key: workerRelayKey(child), receivedAt: now };
  delete r.accepted;
  const owner = S.ownRecordValue(st.tickets, r.parentId);
  if (!owner || owner.runEpoch !== r.parentEpoch || owner.executionRoute?.kind !== "own"
      || owner.executionRoute.revision !== r.revision || child.originConversationId !== owner.originConversationId
      || child.originTopicId !== owner.originTopicId) return;
  await wakeWhenComplete(tx, st, owner, wake, now);
}
