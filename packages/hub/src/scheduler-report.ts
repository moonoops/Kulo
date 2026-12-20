import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskRuntime } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { evaluateInlineClaim } from "./android-delivery.js";
import { isAcpMainBrainConversationInTx, submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import { compact } from "./core/validation.js";
import { formatStagedDiffRelayLines, formatWorkerRelayMessage } from "./prompts/events-and-jobs.js";
import type { WorkerTicketTaskDependencies, WorkerTicketTaskInput, WorkerTicketTaskState } from "./scheduler.js";
import * as ES from "./scheduler-external-settle.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { selectCitedSources } from "./search-sources.js";
import * as S from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { injectEventToolsInTx } from "./tool-surface.js";

export interface WorkerReportDelivery {
  key: string; title: string; role: string; boardId?: string; reviewTicketId?: string; originConvId: number;
  report: P.WorkerReportRecord; stagedDiff?: P.StagedWorkspaceDiffSummary;
  uncertainReason?: P.ExternalAgentUncertainReason; hasNativeSession?: boolean;
}

export async function deliverWorkerRelay(
  rt: TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>, ctx: Context, deps: WorkerTicketTaskDependencies,
  taskId: number, pending: Readonly<P.TicketRecord>, relay: WorkerReportDelivery,
  { evidence, availableSources }: ReturnType<typeof ES.collectSearchEvidence>, waitingReason?: P.TicketWait["reason"],
) {
  const { id: ticketId, runEpoch } = pending;
  const { key, title, role, boardId, reviewTicketId, originConvId, report, stagedDiff, uncertainReason, hasNativeSession } = relay;
  const targetConv = await rt.conversation(originConvId as ConversationId, ctx);
  const sources = selectCitedSources([report.summary, report.deliverable ?? ""].join("\n"), availableSources);
  const searchSuggestions = sources.length
    ? [...new Set(evidence.flatMap((d) => (typeof d?.searchSuggestions === "string" && d.searchSuggestions.length <= 24_000 ? [d.searchSuggestions] : [])))].slice(-3) : [];
  const requestId = `kulo:relay:${ticketId}:${runEpoch}`;
  let notifyInline = false, submittedToChat = false;
  let committed: P.TicketRecord | undefined;
  let acpRelay: AcpMainBrainRelayDispatch | undefined;
  await rt.commit(async (tx) => {
    const st = await tx.doc(S.KuloStateDoc), cur = st.tickets[ticketId];
    const receipt = cur?.finalRelay;
    if (!cur || !receipt || receipt.taskId !== taskId || receipt.runEpoch !== runEpoch || receipt.state !== "pending" || receipt.key !== key) return undefined;
    const sameRun = cur.runEpoch === runEpoch && cur.activeTaskId === undefined;
    const eligible = sameRun && cur.finalRelayPending && cur.deliveryClaim !== "claimed_inline"
      && cur.status === (report.state === "blocked" ? "waiting" : report.state === "failed" ? "failed" : "ready")
      && workerRelayKey(cur) === key && await isWorkerRelayOriginCurrent(tx, cur);
    if (!eligible || !targetConv || Number(targetConv.id) !== originConvId) {
      receipt.state = "withheld";
      delete cur.finalRelayPending;
      if (sameRun && cur.deliveryClaim === "inline_waiting") { cur.deliveryClaim = "escalated"; notifyInline = true; }
      return undefined;
    }
    const paused = st.pausedChats?.[String(originConvId)];
    if (paused?.some((draft) => draft.requestId === requestId) || await tx.submissionByRequest(targetConv.id, requestId)) {
      receipt.state = "submitted";
      if (cur.deliveryClaim === "inline_waiting") { cur.deliveryClaim = "escalated"; notifyInline = true; }
      return undefined;
    }
    const isAcpOrigin = await isAcpMainBrainConversationInTx(tx, originConvId, requestId);
    if (cur.deliveryClaim === "inline_waiting") {
      const ev = evaluateInlineClaim({ ticket: cur, report, stagedDiff, workerArtifacts: st.workerArtifacts?.[ticketId], sources });
      notifyInline = true;
      if (ev.canClaimInline && ev.inlineResult) {
        if (!isAcpOrigin && ev.inlineTools.length) await injectEventToolsInTx(tx, targetConv.id, ev.inlineTools);
        cur.deliveryClaim = "claimed_inline";
        cur.inlineResult = ev.inlineResult;
        receipt.state = "inline";
        committed = cloneDurable(cur);
        return undefined;
      }
      cur.deliveryClaim = "escalated";
    }
    const eventTools = ES.resolveRelayEventTools(stagedDiff, boardId, report);
    if (!isAcpOrigin && eventTools.length) await injectEventToolsInTx(tx, targetConv.id, eventTools);
    const stagedLines = stagedDiff ? formatStagedDiffRelayLines(stagedDiff, { acpMainBrain: isAcpOrigin, ticketId }) : [];
    const reviewInstruction = cur.delegation && report.state === "ready"
      ? cur.delegation.reworkCount > 0
        ? "One revision has already run. Tell the user about any remaining gap and ask how to proceed."
        : "Check the evidence against the acceptance criteria. For a gap, request at most one in-scope revision on this same task via steer."
      : "";
    const relayText = formatWorkerRelayMessage(compact({
      ticketId, title, role, boardId, reviewTicketId, report, stagedLines, sources, uncertainReason, hasNativeSession,
      acpMainBrain: isAcpOrigin,
    }));
    const submitted = await submitAutomaticChatInputWithMeta(tx, targetConv, {
      type: "input", content: [relayText, reviewInstruction].filter(Boolean).join("\n"), whenBusy: "followUp", requestId,
      entry: {
        kind: S.WorkerRelayEntry.kind,
        data: compact({
          requestId, ticketId, title, role, state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
          pendingAssets: report.attachments?.length ? report.attachments.map((a) => a.id) : undefined,
          question: report.question ?? null, sources: sources.length ? sources : undefined,
          searchSuggestions: searchSuggestions.length ? searchSuggestions : undefined,
        }),
      },
    }, rt.now());
    acpRelay = submitted.acpRelay;
    submittedToChat = submitted.submissionId !== undefined || Boolean(paused?.some((draft) => draft.requestId === requestId));
    receipt.state = submittedToChat ? "submitted" : "withheld";
    if (submittedToChat) committed = cloneDurable(cur);
    return undefined;
  }, ctx);
  // Publish the claim and its receipt together. The push consumer must never see an unclaimed result.
  deps.onTicketsChanged?.();
  if (notifyInline) deps.onInlineCandidateSettled?.(ticketId);
  if (committed) {
    const warn = (operation: string) => (err: unknown) => {
      console.warn("[KuloWorkerRelay]", ticketId, operation, deps.redact?.(String(err)) ?? "failed");
    };
    const current = async () => {
      let valid = false;
      await rt.commit(async (tx) => { valid = await isWorkerRelayCommitted(tx, ticketId, key); return undefined; }, ctx);
      return valid;
    };
    if (waitingReason && await current()) deps.onTicketWaiting?.(ticketId, waitingReason);
    if (submittedToChat && deps.onOriginConversationRelayed && await current()) {
      await deps.onOriginConversationRelayed(originConvId, ctx).catch(warn("watch"));
    }
    if (acpRelay && deps.onAcpMainBrainRelay && await current()) {
      await Promise.resolve(deps.onAcpMainBrainRelay(acpRelay, ctx)).catch(warn("wake"));
    }
    if (deps.onTicketRelayCommitted && await current()) await deps.onTicketRelayCommitted(ticketId, key, ctx);
    if (committed.externalExecution) {
      if (report.state === "ready" && report.proposedFacts?.length && deps.commitProposedFacts && await current()) {
        await deps.commitProposedFacts(committed, report.proposedFacts, ctx).catch(warn("facts"));
      }
      if (deps.retainExternalMemory && await current()) {
        await deps.retainExternalMemory(committed, report, ctx).catch(warn("report"));
      }
    }
  }
}
