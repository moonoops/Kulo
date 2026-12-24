import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskRuntime } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { isEffectiveExternalReadOnly } from "@kulo/protocol";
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
import { workspaceAuthor, workspaceMember } from "./workspace-context.js";
import { KuloSettingsDoc } from "./settings.js";
import {
  collectAssignmentResults,
  prepareSequentialAssignmentAdvanceInTx,
  type PreparedSequentialAdvanceOutcome,
  type SequentialAdvanceHost,
} from "./workspace-workflow.js";
import { publishMemberUpdate } from "./workspace-delivery.js";
import { workerFollowUpBlock } from "./ticket-handoff.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import { computeDeliverableRevision, isVerificationAcceptedForCurrentTicket } from "./work-verification.js";

export interface WorkerReportDelivery {
  key: string; title: string; role: string; boardId?: string; reviewTicketId?: string; originConvId: number;
  report: P.WorkerReportRecord; stagedDiff?: P.StagedWorkspaceDiffSummary;
  uncertainReason?: P.ExternalAgentUncertainReason; hasNativeSession?: boolean;
}

export async function deliverWorkerRelay(
  rt: TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>, ctx: Context, deps: WorkerTicketTaskDependencies,
  taskId: number, pending: Readonly<P.TicketRecord>, relay: WorkerReportDelivery,
  { evidence, availableSources }: ReturnType<typeof ES.collectSearchEvidence>, waitingReason?: P.TicketWait["reason"],
  spawnNextWorkerTaskInTx?: SequentialAdvanceHost["spawnNextWorkerTaskInTx"],
) {
  const { id: ticketId, runEpoch } = pending;
  const { key, title, role, boardId, reviewTicketId, originConvId, report, stagedDiff, uncertainReason, hasNativeSession } = relay;
  const targetConv = await rt.conversation(originConvId as ConversationId, ctx);
  const sources = selectCitedSources([report.summary, report.deliverable ?? ""].join("\n"), availableSources);
  const searchSuggestions = sources.length
    ? [...new Set(evidence.flatMap((d) => (typeof d?.searchSuggestions === "string" && d.searchSuggestions.length <= 24_000 ? [d.searchSuggestions] : [])))].slice(-3) : [];
  const requestId = `kulo:relay:${ticketId}:${runEpoch}`;
  let busy = false;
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
    if (report.state === "blocked" && await publishMemberUpdate(tx, cur)) {
      submittedToChat = true;
      receipt.state = "submitted";
      committed = cloneDurable(cur);
      return;
    }
    const paused = st.pausedChats?.[String(originConvId)];
    const alreadySubmitted = Boolean(await tx.submissionByRequest(targetConv.id, requestId));
    if (alreadySubmitted || paused?.some((draft) => draft.requestId === requestId)) {
      receipt.state = alreadySubmitted ? "submitted" : "pending";
      delete cur.finalRelayPending;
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
    const batch = await collectAssignmentResults(tx, st, cur);
    if (batch.busy) { busy = true; return; }
    const handover = cur.memberExecution ? await deps.prepareMemberRelay?.(tx, cur) : undefined;
    if (handover === "busy") { busy = true; return; }
    if (handover === "withheld") { receipt.state = "withheld"; delete cur.finalRelayPending; return; }
    let preparedAdvance: PreparedSequentialAdvanceOutcome = { kind: "none" };
    if (!paused && report.state === "ready" && spawnNextWorkerTaskInTx) {
      // Preflight only (never commit T2 before main-brain review completes without rework/steer).
      preparedAdvance = await prepareSequentialAssignmentAdvanceInTx(tx, st, cur, key, {
        envManager: deps.envManager, uploads: deps.uploads, redact: deps.redact,
        allowUnreviewed: true, spawnNextWorkerTaskInTx,
      }, rt.now());
    }
    const eventTools = [...new Set([
      ...ES.resolveRelayEventTools(stagedDiff, boardId, report),
      ...batch.others.flatMap(t => ES.resolveRelayEventTools(t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff, t.boardId, t.latestReport!)),
    ])];
    if (!isAcpOrigin && eventTools.length) await injectEventToolsInTx(tx, targetConv.id, eventTools);
    const stagedLines = stagedDiff ? formatStagedDiffRelayLines(stagedDiff, { acpMainBrain: isAcpOrigin, ticketId }) : [];
    const cannotResume = workerFollowUpBlock(cur) === "settled";
    const reviewInstruction = cur.delegation && report.state === "ready"
      ? cannotResume
        ? "Check the evidence against the acceptance criteria. This worker cannot resume. Use its verified results to finish the requested deliverable directly within your permissions. Report any remaining gap without repeating prior actions."
        : cur.delegation.reworkCount > 0
          ? "One revision has already run. Tell the user about any remaining gap and ask how to proceed."
          : "Check the evidence against the acceptance criteria. For a gap, request at most one in-scope revision on this same task via steer."
      : "";
    // Only a captured delegation binds the acceptance criteria to the
    // execution grant rechecked above. Do not replay the entire assignment.
    const acceptance = cur.delegation && report.state === "ready" && cur.acceptance
      ? deps.redact?.(cur.acceptance) ?? cur.acceptance : undefined;
    const ext = cur.externalExecution;
    const noStagedFiles = !stagedDiff && (isEffectiveExternalReadOnly(cur)
      || (ext?.workspaceMode === "staged" && ext.stagedDiff?.hasChanges === false));
    const relayText = formatWorkerRelayMessage(compact({
      ticketId, title, role: cur.memberExecution?.name ?? role, previewOnly: cur.memberExecution?.previewOnly, boardId, reviewTicketId, report, stagedLines, sources, uncertainReason, hasNativeSession,
      acpMainBrain: isAcpOrigin, cannotResume, acceptance, noStagedFiles,
    }));
    const peers = batch.others.map(t => {
      const diff = S.hasPendingWorkspaceApply(t) && (t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff);
      return formatWorkerRelayMessage(compact({
        ticketId: t.id, title: t.title, role: t.memberExecution!.name, previewOnly: t.memberExecution?.previewOnly, report: t.latestReport!,
        boardId: t.boardId, reviewTicketId: t.reviewTicketId, acceptance: t.acceptance,
        stagedLines: diff ? formatStagedDiffRelayLines(diff, { acpMainBrain: isAcpOrigin, ticketId: t.id }) : [],
        acpMainBrain: isAcpOrigin, hasNativeSession: !!t.externalExecution?.sessionId,
        cannotResume: workerFollowUpBlock(t) === "settled", uncertainReason: t.externalExecution?.uncertainReason,
      }));
    });
    const pendingAssets = [...new Set([cur, ...batch.others].flatMap(t => t.latestReport?.attachments?.map(a => a.id) ?? []))];
    const primaryDelivRev = computeDeliverableRevision(cur, report);
    const combinedMembers = batch.others.length
      ? [
          { ticketId: cur.id, runEpoch: cur.runEpoch, deliverableRevision: primaryDelivRev, relayKey: key },
          ...batch.others.map((t) => ({
            ticketId: t.id,
            runEpoch: t.runEpoch,
            deliverableRevision: computeDeliverableRevision(t, t.latestReport),
            relayKey: t.finalRelay!.key,
          })),
        ]
      : undefined;
    const next = preparedAdvance.kind === "ready"
      ? `Hub verified this stage; once your review reply commits without steering or rejecting this task, Hub will automatically start the next authorized stage (${preparedAdvance.memberName}). Do NOT call kulo_dispatch.`
      : preparedAdvance.kind === "blocked"
        ? `Next authorized stage could not be automatically started by Hub (${preparedAdvance.reason}). Do NOT call kulo_dispatch; explain the blocker clearly to the user.`
        : peers.length ? "Review these results together. Reply once, distinguishing completed, pending approval and blocked work." : "";
    const reporter = cur.memberExecution && workspaceMember(st, cur.memberExecution.authorId, (await tx.doc(KuloSettingsDoc)).presentation.agentName);
    const submitted = await submitAutomaticChatInputWithMeta(tx, targetConv, {
      type: "input", content: [relayText, ...peers, reviewInstruction, next].filter(Boolean).join("\n"), whenBusy: "followUp", requestId,
      entry: {
        kind: S.WorkerRelayEntry.kind,
        data: compact({
          ...(reporter && { workspaceAuthor: { ...workspaceAuthor(reporter, cur.memberExecution?.authorThinkingLevelOverride, cur.memberExecution?.authorThinkingLevelLabel) } }),
          requestId, ticketId, runEpoch: cur.runEpoch, relayKey: key, deliverableRevision: primaryDelivRev,
          combinedMembers,
          title, role, state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
          pendingAssets: pendingAssets.length ? pendingAssets : undefined,
          question: report.question ?? null, sources: sources.length ? sources : undefined,
          searchSuggestions: searchSuggestions.length ? searchSuggestions : undefined,
        }),
      },
    }, rt.now());
    if (submitted.submissionId !== undefined) await handover?.();
    acpRelay = submitted.acpRelay;
    submittedToChat = submitted.submissionId !== undefined;
    const queuedInPaused = !submittedToChat && Boolean(st.pausedChats?.[String(originConvId)]?.some((draft) => draft.requestId === requestId));
    receipt.state = submittedToChat ? "submitted" : queuedInPaused ? "pending" : "withheld";
    delete cur.finalRelayPending;
    if (submittedToChat || queuedInPaused) {
      if (batch.others.length) {
        receipt.combined = batch.others.map((t) => ({
          ticketId: t.id,
          runEpoch: t.runEpoch,
          deliverableRevision: computeDeliverableRevision(t, t.latestReport),
          key: t.finalRelay!.key,
        }));
        for (const t of batch.others) {
          t.finalRelay!.state = submittedToChat ? "submitted" : "pending";
          t.finalRelay!.combinedPrimary = { ticketId: cur.id, runEpoch: cur.runEpoch, requestId };
          delete t.finalRelayPending;
        }
      }
      if (submittedToChat) committed = cloneDurable(cur);
    }
    return undefined;
  }, ctx);
  if (busy) return "busy" as const;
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
    if (committed.externalExecution && !committed.memberExecution && isVerificationAcceptedForCurrentTicket(committed)) {
      if (report.state === "ready" && report.proposedFacts?.length && deps.commitProposedFacts && await current()) {
        await deps.commitProposedFacts(committed, report.proposedFacts, ctx).catch(warn("facts"));
      }
      if (deps.retainExternalMemory && await current()) {
        await deps.retainExternalMemory(committed, report, ctx).catch(warn("report"));
      }
    }
  }
}
