import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { parkForMembers, receiveMemberReport, shouldParkForMembers, type MemberWake } from "./execution-wait.js";
import { executionBriefFacts, formatWorkerRelayMessage } from "./prompts/events-and-jobs.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { readOwnExecutionBrief } from "./scheduler-report.js";
import * as S from "./state.js";
import { submitOriginEventInTx } from "./ticket-dispatch.js";
import { workerFollowUpBlock } from "./ticket-handoff.js";
import { publishMemberUpdate } from "./workspace-delivery.js";

/** Recovery may park a worker before deliver_report. Commit the same internal
 * receipt then, without treating signed approval requests as worker results. */
export async function settleRecoveredWait(
  tx: Tx, st: S.KuloDurableState, live: P.TicketRecord, wake: MemberWake, now: number,
) {
  if (shouldParkForMembers(st, live)) {
    await parkForMembers(tx, st, live, wake, now);
    return true;
  }
  const w = live.waiting;
  if ((w?.reason === "coordinator" || w?.reason === "user") && !w.waitToken && !w.cardId && !w.requestId) {
    if (isInternalAssignment(live)) {
      if (live.latestReport?.state !== "blocked") live.latestReport = {state: "blocked", summary: w.detail || "成员工作已暂停。", at: now};
      await receiveMemberReport(tx, st, live, wake, now);
      return true;
    }
    if (live.memberExecution?.mode === "delegated" && live.memberExecution.scope !== "private"
        && live.latestReport?.state === "blocked" && live.latestReport.question?.trim()) {
      if (!live.wakePending && await isWorkerRelayOriginCurrent(tx, live)) await publishMemberUpdate(tx, live);
      return true;
    }
  }
  return isInternalAssignment(live);
}

export async function submitParkedQuestion(
  tx: Tx, origin: Parameters<typeof submitOriginEventInTx>[1], expected: Readonly<P.TicketRecord>, coordinator: boolean,
) {
  const ticketId = expected.id, cur = (await tx.doc(S.KuloStateDoc)).tickets[ticketId];
  if (!cur || cur.runEpoch !== expected.runEpoch || cur.status !== "waiting" || cur.wakePending || isInternalAssignment(cur)
      || cur.waiting?.reason !== (coordinator ? "coordinator" : "user")
      || cur.originConversationId !== Number(origin.id) || !await isWorkerRelayOriginCurrent(tx, expected)) return;
  const report = cur.latestReport?.state === "blocked" ? cur.latestReport : undefined;
  const question = report?.question ?? cur.waiting?.detail ?? "请确认下一步";
  const brief = await readOwnExecutionBrief(tx, cur);
  const requestId = coordinator ? `kulo:relay:${ticketId}:${cur.runEpoch}` : `kulo:wait-user:${ticketId}:${cur.runEpoch}`;
  return submitOriginEventInTx(tx, origin, {
    content: ({ isAcp }) => coordinator
      ? formatWorkerRelayMessage({ ticketId, title: cur.title, role: cur.role, ownExecution: cur.executionRoute?.kind === "own",
          brief, cannotResume: workerFollowUpBlock(cur) === "settled", uncertainReason: cur.externalExecution?.uncertainReason,
          report: report ?? { state: "blocked", summary: question, question, at: Date.now() }, acpMainBrain: isAcp })
      : [
        "[KULO_WORKER_RELAY]", brief && executionBriefFacts(brief),
        `Ticket ${P.escapeUntrustedText(cur.title)} is waiting on user confirmation:`,
        P.wrapUntrustedXmlBlock("untrusted_question", question),
        "Relay this single question concisely in the active conversation language without exposing internal IDs.",
      ].filter(Boolean).join("\n"),
    requestId,
    entryKind: S.WorkerRelayEntry.kind,
    entryData: { ticketId, requestId, title: cur.title, role: cur.role, state: "blocked", summary: report?.summary ?? question, question, deliverable: report?.deliverable ?? null },
    eventTools: coordinator ? ["kulo_inspect", "kulo_ticket_ask_user"] : undefined,
  });
}
