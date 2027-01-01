import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { isEffectiveExternalReadOnly, redactSensitiveText } from "@kulo/protocol";
import { evaluateInlineClaim, inlineDeliveryView } from "./android-delivery.js";
import { reportArtifactPreviews } from "./artifact-evidence.js";
import { isTextMime } from "./asset-publication.js";
import { assignmentDeliveries } from "./assignment-receipts.js";
import { originalEvidence } from "./execution-original.js";
import { chatRoutingData, KuloUserEntry } from "./chat-submissions.js";
import { automaticRoute, submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import { ticketVoiceRoute, voiceReplyInstructions, type VoiceReplyRoute } from "./voice-delivery.js";
import { compact } from "./core/validation.js";
import { ownBriefTarget, ownExecutionBrief } from "./execution-brief.js";
import { assignmentWork, currentAmendment, isInternalAssignment } from "./execution-wait-guard.js";
import { incompleteAssignment } from "./execution-wait.js";
import { isDetachedOwner } from "./main-brain-state.js";
import { formatStagedDiffRelayLines, formatWorkerRelayMessage } from "./prompts/events-and-jobs.js";
import type { WorkerTicketTaskDependencies, WorkerTicketTaskInput, WorkerTicketTaskState } from "./scheduler.js";
import * as ES from "./scheduler-external-settle.js";
import {
  isWorkerRelayCommitted, isWorkerRelayOriginCurrent, isWorkerRelayWakeCurrent, matchesWorkerRelayRun, ordinaryRelayRetryAt, recordOrdinaryRelay,
  workerRelayGroup, workerRelayKey,
} from "./scheduler-relay.js";
import { resolveKuloFallbackRelayInTx } from "./worker-relay-fallback.js";
import { selectCitedSources } from "./search-sources.js";
import * as S from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import type { KuloUploadStore } from "./uploads.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { workspaceAuthor, workspaceMember, workspaceTopic } from "./workspace-context.js";
import { registerWorkspaceRun } from "./workspace-run-state.js";
import { KuloSettingsDoc } from "./settings.js";
import {
  prepareSequentialAssignmentAdvanceInTx,
  type PreparedSequentialAdvanceOutcome,
  type SequentialAdvanceHost,
} from "./workspace-workflow.js";
import { publishMemberUpdate } from "./workspace-delivery.js";
import { workspaceTicketSource } from "./workspace-ticket-source.js";
import { workerFollowUpBlock } from "./ticket-handoff.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import { computeDeliverableRevision, isVerificationAcceptedForCurrentTicket, workerRelayMember } from "./work-verification.js";

type Ticket = Readonly<P.TicketRecord>;

async function publishedOriginals(tx: Tx, t: Ticket, digest: Map<string, string>) {
  const cid = t.originConversationId, source = t.memberExecution?.sourceEntryId;
  const published: string[] = [];
  if (!cid || !source || !digest.size || typeof tx.scanEntries !== "function") return published;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: cid as ConversationId, minEntryId: source as EntryId }, 64, cursor);
    for (const entry of page.items) {
      if (!ContentPublicationEntry.is(entry) || entry.conversationId !== cid || entry.data.source?.conversationId !== cid) continue;
      const receipt = entry.data.delivery;
      if (!receipt || receipt.ticketId !== t.id || receipt.runEpoch !== t.runEpoch || receipt.sourceEntryId !== source) continue;
      for (const part of entry.data.parts) {
        if ("assetId" in part && part.assetId && part.asset?.id === part.assetId && part.asset.kind === part.type
            && digest.get(part.assetId) === receipt.digest) {
          published.push(part.assetId);
          digest.delete(part.assetId);
        }
      }
    }
    cursor = page.next;
  } while (cursor && digest.size);
  return published;
}

/** Called inside the authorized handoff transaction, after the live origin
 * and run have been checked. Never use resume prompts or child transcripts. */
export async function readOwnExecutionBrief(tx: Tx, t: Ticket, uploads?: KuloUploadStore, redactText?: (s: string) => string) {
  const route = t.executionRoute;
  if (route?.kind !== "own") return;
  const scope = await ticketReviewScope(tx), st = scope.state;
  if (!ownBriefTarget(st, t) || ticketResultReview(scope, t)) return;
  const redact = (s: string) => redactSensitiveText(redactText?.(s) ?? s);
  const entries = await Promise.all(route.sourceEntryIds.map(id => tx.entry(id as EntryId)));
  const request = entries.length && entries.every(e => e && e.conversationId === t.originConversationId && KuloUserEntry.is(e)
    && !e.data.workspaceAnswer && !chatRoutingData(e).requestId?.startsWith("kulo:"))
    ? redact(redactText ? entries.map(e => chatRoutingData(e).text ?? "").join("\n") : t.goal) : undefined;
  const membersCurrent = !incompleteAssignment(st, t);
  const children = membersCurrent ? assignmentWork(st, t).remaining : [];
  const unavailable: string[] = [], inChat = new Map<string, string>();
  const textOriginals: { id: string; digest: string }[] = [];
  const report = t.latestReport;
  if (report?.state === "ready" && t.status === "ready") {
    for (const file of report.attachments ?? []) {
      const producer = children.find(c => c.latestReport?.attachments?.some(a => a.id === file.id));
      const result = originalEvidence(scope, t, producer ?? t, file, uploads);
      if (!result) { unavailable.push(file.id); continue; }
      if (result.inChat) inChat.set(file.id, result.digest);
      if (report.deliverable && !report.overflowAsset && file.kind === "file" && isTextMime(file.mimeType)) {
        textOriginals.push({ id: file.id, digest: result.digest });
      }
    }
    if (report.overflowAsset && !originalEvidence(scope, t, t, report.overflowAsset, uploads)) unavailable.push(report.overflowAsset.id);
  }
  const posted: string[] = [];
  const memberDeliveries: NonNullable<import("./execution-brief.js").ExecutionBrief["memberDeliveries"]> = [];
  for (const { ticket, publication } of await assignmentDeliveries(tx, st, t)) {
    const files = ticket.latestReport?.publicSubmission?.files ?? [];
    let available = true;
    if (publication) for (const file of files) {
      const a = ticket.latestReport?.attachments?.find(a => a.id === file.id);
      if (!a || originalEvidence(scope, t, ticket, a, uploads)?.digest !== file.digest) {
        unavailable.push(file.id);
        available = false;
      } else posted.push(file.id);
    }
    memberDeliveries.push({ member: redact(ticket.memberExecution!.name), messageId: publication?.entryId,
      files: files.length, state: !publication ? "pending" : available ? "published" : "unavailable" });
  }
  const amendment = currentAmendment(t);
  const brief = ownExecutionBrief(st, t, {
    request, amendment: amendment && redact(amendment), membersCurrent, unavailable,
    published: [...posted, ...await publishedOriginals(tx, t, inChat)], redact, language: (await tx.doc(KuloSettingsDoc)).presentation?.language,
  });
  if (brief && memberDeliveries.length) brief.memberDeliveries = memberDeliveries;
  if (brief?.originalsVerified && !brief.withholdAttachments && textOriginals.length) brief.textOriginals = textOriginals;
  return brief;
}

function ordinaryReport(t: P.TicketRecord) {
  return t.status === "ready" && t.latestReport?.state === "ready" && !t.latestReport.question
    && !t.latestReport.readOnlyViolation && !t.externalExecution?.pendingPermissions?.length
    && t.requestedReplyEpoch !== t.runEpoch && !S.hasPendingWorkspaceApply(t) && !t.waiting;
}

type Evidence = ReturnType<typeof ES.collectSearchEvidence>;
function citedEvidence(report: P.WorkerReportRecord, { evidence, availableSources }: Evidence) {
  const sources = selectCitedSources([report.summary, report.deliverable ?? ""].join("\n"), availableSources);
  const searchSuggestions = sources.length
    ? [...new Set(evidence.flatMap((d) => (typeof d?.searchSuggestions === "string" && d.searchSuggestions.length <= 24_000 ? [d.searchSuggestions] : [])))].slice(-3) : [];
  return { sources, searchSuggestions };
}

/** Set the cut-off in the settlement transaction, before another worker can
 * finish. Re-entering deliver_report must never move an existing cut-off. */
export function openWorkerRelayWindow(st: S.KuloDurableState, t: P.TicketRecord, now: number, evidence: Evidence) {
  if (t.executionRoute !== undefined || !ordinaryReport(t) || !t.finalRelay) return;
  const group = workerRelayGroup(t);
  let parallel = false;
  for (const peer of Object.values(st.tickets)) {
    if (peer.executionRoute !== undefined || peer.id === t.id || peer.originConversationId !== t.originConversationId || peer.waiting) continue;
    const running = peer.status === "running" && peer.requestedReplyEpoch !== peer.runEpoch;
    const until = peer.finalRelayPending && peer.finalRelay?.state === "pending"
      && peer.finalRelay.runEpoch === peer.runEpoch && peer.finalRelay.batchUntil;
    if ((!running && !until) || workerRelayGroup(peer) !== group) continue;
    if (until && until > now) {
      t.finalRelay.batchUntil = until;
      break;
    }
    parallel ||= running;
  }
  if (parallel) t.finalRelay.batchUntil ??= now + 2_000;
  if (t.finalRelay.batchUntil && evidence.availableSources.length) {
    const cited = citedEvidence(t.latestReport!, evidence);
    if (cited.sources.length) t.finalRelay.pendingCitations = cited;
  }
}

async function collectReadyPeers(tx: Tx, st: S.KuloDurableState, cur: P.TicketRecord, voiceReply?: VoiceReplyRoute) {
  const others: P.TicketRecord[] = [];
  const until = cur.finalRelay?.batchUntil;
  if (cur.executionRoute !== undefined || until === undefined || !ordinaryReport(cur) || cur.latestReport?.overflowAsset) return others;
  const cid = cur.originConversationId!;
  const ordered = st.workspaceReplies?.[cid]?.remaining.length;
  if (cur.relayAssistant?.mainBrain) {
    const current = workspaceTopic(st, cid)?.assistant ?? (await tx.doc(KuloSettingsDoc)).model;
    if (isDetachedOwner(cid, current, cur.relayAssistant)) return others;
  }
  const group = workerRelayGroup(cur);
  const source = (t: P.TicketRecord) => t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId;
  for (const t of Object.values(st.tickets)) {
    const receipt = t.finalRelay;
    if (t.executionRoute !== undefined || t.id === cur.id || !t.finalRelayPending || receipt?.state !== "pending" || receipt.batchUntil !== until
      || t.activeTaskId !== undefined || receipt.runEpoch !== t.runEpoch || !ordinaryReport(t)
      || t.deliveryClaim === "inline_waiting" || t.deliveryClaim === "claimed_inline"
      || workerRelayGroup(t) !== group || receipt.key !== workerRelayKey(t) || !await isWorkerRelayOriginCurrent(tx, t)) continue;
    // Detached reviews and private report pages authorize one specific
    // ticket. File publication and ordered replies bind to the user's request.
    if (t.latestReport?.overflowAsset || ((ordered || cur.latestReport?.attachments?.length || t.latestReport?.attachments?.length)
      && source(cur) !== source(t))) continue;
    // Never combine another request with a call's private result or written deliverable.
    if (source(cur) !== source(t) && (voiceReply || await ticketVoiceRoute(tx, t))) continue;
    others.push(t);
  }
  return others;
}

export interface WorkerReportDelivery {
  key: string; title: string; role: string; boardId?: string; reviewTicketId?: string; originConvId: number;
  report: P.WorkerReportRecord; stagedDiff?: P.StagedWorkspaceDiffSummary;
  uncertainReason?: P.ExternalAgentUncertainReason; hasNativeSession?: boolean;
}

export async function deliverWorkerRelay(
  rt: TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>, ctx: Context, deps: WorkerTicketTaskDependencies,
  taskId: number, pending: Readonly<P.TicketRecord>, relay: WorkerReportDelivery,
  evidence: Evidence, waitingReason?: P.TicketWait["reason"],
  spawnNextWorkerTaskInTx?: SequentialAdvanceHost["spawnNextWorkerTaskInTx"],
) {
  if (isInternalAssignment(pending)) return;
  const { id: ticketId, runEpoch } = pending;
  const { key, title, role, boardId, reviewTicketId, originConvId, report, stagedDiff, uncertainReason, hasNativeSession } = relay;
  const stateSnap = await rt.snapshot(S.KuloStateDoc, ctx);
  const rootConvId = stateSnap?.topics?.root?.conversationId;
  const targetConv = await rt.conversation(originConvId as ConversationId, ctx);
  const rootConv = rootConvId && rootConvId !== originConvId
    ? await rt.conversation(rootConvId as ConversationId, ctx)
    : targetConv;
  const cached = pending.finalRelay?.runEpoch === runEpoch ? pending.finalRelay.pendingCitations : undefined;
  const { sources, searchSuggestions } = cached ?? citedEvidence(report, evidence);
  const requestId = `kulo:relay:${ticketId}:${runEpoch}`;
  let retryAt: number | undefined;
  let notifyInline = false, submittedToChat = false, usedFallback = false;
  let deliveryConvId = originConvId;
  let committed: P.TicketRecord | undefined;
  let committedPeers: P.TicketRecord[] = [];
  let acpRelay: AcpMainBrainRelayDispatch | undefined;
  await rt.commit(async (tx) => {
    const st = await tx.doc(S.KuloStateDoc), cur = st.tickets[ticketId];
    const receipt = cur?.finalRelay;
    if (!cur?.finalRelayPending || !receipt || receipt.taskId !== taskId || receipt.runEpoch !== runEpoch || receipt.state !== "pending" || receipt.key !== key) return undefined;
    const sameRun = cur.runEpoch === runEpoch && cur.activeTaskId === undefined;
    const baseValid = sameRun && !isInternalAssignment(cur) && cur.deliveryClaim !== "claimed_inline"
      && !(report.state === "ready" && incompleteAssignment(st, cur))
      && cur.status === (report.state === "blocked" ? "waiting" : report.state === "failed" ? "failed" : "ready")
      && workerRelayKey(cur) === key;
    const withhold = () => {
      delete receipt.fallbackConversationId;
      receipt.state = "withheld";
      delete cur.finalRelayPending;
      if (sameRun && cur.deliveryClaim === "inline_waiting") { cur.deliveryClaim = "escalated"; notifyInline = true; }
    };
    const deliverFallbackToRoot = async () => {
      const fb = await resolveKuloFallbackRelayInTx(tx, cur, { matchesRun: matchesWorkerRelayRun, relayKey: workerRelayKey });
      if (!fb || !rootConv || Number(rootConv.id) !== fb.rootConvId) { withhold(); return; }
      if (cur.deliveryClaim === "inline_waiting") { cur.deliveryClaim = "escalated"; notifyInline = true; }
      const fbCid = fb.rootConvId;
      const fbPaused = st.pausedChats?.[String(fbCid)];
      const fbAlready = Boolean(await tx.submissionByRequest(rootConv.id, requestId));
      if (fbAlready || fbPaused?.some((draft) => draft.requestId === requestId)) {
        receipt.fallbackConversationId = fbCid;
        receipt.state = fbAlready ? "submitted" : "pending";
        delete cur.finalRelayPending;
        return;
      }
      const { native: isAcpRoot } = await automaticRoute(tx, fbCid);
      const fbTools = ES.resolveRelayEventTools(stagedDiff, boardId, report);
      if (!isAcpRoot && fbTools.length) await injectEventToolsInTx(tx, rootConv.id, fbTools);
      const fbStagedLines = stagedDiff ? formatStagedDiffRelayLines(stagedDiff, { acpMainBrain: isAcpRoot, ticketId }) : [];
      const fbExt = cur.externalExecution;
      const fbNoStaged = !stagedDiff && (isEffectiveExternalReadOnly(cur)
        || (fbExt?.workspaceMode === "staged" && fbExt.stagedDiff?.hasChanges === false));
      const fbRelay = compact({
        ticketId, title, role: cur.memberExecution?.name ?? role, previewOnly: cur.memberExecution?.previewOnly, boardId, reviewTicketId,
        report, stagedLines: fbStagedLines, sources, uncertainReason, hasNativeSession,
        acpMainBrain: isAcpRoot, cannotResume: true, noStagedFiles: fbNoStaged, ownExecution: false, assetToolsAvailable: true,
        fallbackRelay: compact({ originTopicTitle: fb.originLabel, originalSpeaker: cur.memberExecution?.name }),
      });
      const fbText = formatWorkerRelayMessage(fbRelay);
      const fbPrimary = workerRelayMember(cur, report, key);
      receipt.fallbackConversationId = fbCid;
      const fbSubmitted = await submitAutomaticChatInputWithMeta(tx, rootConv, {
        type: "input", content: fbText, whenBusy: "followUp", requestId,
        entry: {
          kind: S.WorkerRelayEntry.kind,
          data: compact({
            requestId, ...fbPrimary, fallbackFromTopicId: cur.originTopicId, fallbackFromTopicTitle: fb.originLabel,
            title, role, state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
            question: report.question ?? null, sources: sources.length ? sources : undefined,
            searchSuggestions: searchSuggestions.length ? searchSuggestions : undefined,
          }),
        },
      }, rt.now());
      acpRelay = fbSubmitted.acpRelay;
      submittedToChat = fbSubmitted.submissionId !== undefined;
      const fbQueued = !submittedToChat && Boolean(st.pausedChats?.[String(fbCid)]?.some((draft) => draft.requestId === requestId));
      if (submittedToChat || fbQueued) {
        receipt.state = submittedToChat ? "submitted" : "pending";
        delete cur.finalRelayPending;
        delete receipt.pendingCitations;
        deliveryConvId = fbCid;
        usedFallback = true;
        if (submittedToChat) committed = cloneDurable(cur);
      } else {
        withhold();
      }
    };
    const originCurrent = baseValid && await isWorkerRelayOriginCurrent(tx, cur);
    if (!baseValid) { withhold(); return undefined; }
    if (!originCurrent) { await deliverFallbackToRoot(); return undefined; }
    if (!targetConv || Number(targetConv.id) !== originConvId) { withhold(); return undefined; }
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
    const { native: isAcpOrigin, detached } = await automaticRoute(tx, originConvId, requestId);
    let inlineBrief: Awaited<ReturnType<typeof readOwnExecutionBrief>>;
    if (cur.deliveryClaim === "inline_waiting") {
      const ev = evaluateInlineClaim({ ticket: cur, report, stagedDiff, workerArtifacts: st.workerArtifacts?.[ticketId], sources });
      notifyInline = true;
      // Dispatch results cannot be paged. Keep the ordinary relay when the
      // active ACP receiver cannot take the whole authorized projection.
      if (isAcpOrigin && ev.inlineResult) inlineBrief = await readOwnExecutionBrief(tx, cur, deps.uploads, deps.redact);
      if (ev.canClaimInline && ev.inlineResult && (!isAcpOrigin ||
        deps.canReceiveInline?.(cur, inlineDeliveryView(ev.inlineResult, cur.latestReport, inlineBrief)))) {
        if (!isAcpOrigin && ev.inlineTools.length) await injectEventToolsInTx(tx, targetConv.id, ev.inlineTools);
        cur.deliveryClaim = "claimed_inline";
        cur.inlineResult = ev.inlineResult;
        receipt.state = "inline";
        committed = cloneDurable(cur);
        return undefined;
      }
      cur.deliveryClaim = "escalated";
    }
    const ordinary = ordinaryReport(cur);
    if (ordinary) {
      const now = rt.now();
      // Apply backpressure before admitting the batch. Once admitted, the
      // built-in inbox and native enqueueRelay both use a follow-up boundary.
      const until = Math.max(receipt.batchUntil ?? 0, ordinaryRelayRetryAt(st, originConvId, now) ?? 0);
      if (until > now) { retryAt = until; return; }
    }
    // The model may be idle while its public answer is still being committed.
    // Keep this relay pending until the prior answer has its own durable link.
    const active = st.workspaceRuns?.[originConvId];
    if (active && !active.failed) { retryAt = rt.now() + 500; return; }
    const source = await workspaceTicketSource(tx, st, cur);
    if (st.workspaceLanes?.[originConvId] && !source) { await deliverFallbackToRoot(); return undefined; }
    const handover = cur.memberExecution ? await deps.prepareMemberRelay?.(tx, cur) : undefined;
    if (handover === "busy") { retryAt = rt.now() + 500; return; }
    if (handover === "withheld") { await deliverFallbackToRoot(); return undefined; }
    const voiceReply = await ticketVoiceRoute(tx, cur);
    const others = await collectReadyPeers(tx, st, cur, voiceReply);
    let preparedAdvance: PreparedSequentialAdvanceOutcome = { kind: "none" };
    if (!cur.executionRoute && !paused && report.state === "ready" && spawnNextWorkerTaskInTx) {
      // Preflight only (never commit T2 before main-brain review completes without rework/steer).
      preparedAdvance = await prepareSequentialAssignmentAdvanceInTx(tx, st, cur, key, {
        envManager: deps.envManager, uploads: deps.uploads, redact: deps.redact,
        allowUnreviewed: true, spawnNextWorkerTaskInTx,
      }, rt.now());
    }
    const eventTools = [...new Set([
      ...ES.resolveRelayEventTools(stagedDiff, boardId, report),
      ...others.flatMap(t => ES.resolveRelayEventTools(t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff, t.boardId, t.latestReport!)),
    ])];
    if (!isAcpOrigin && eventTools.length) await injectEventToolsInTx(tx, targetConv.id, eventTools);
    const stagedLines = stagedDiff ? formatStagedDiffRelayLines(stagedDiff, { acpMainBrain: isAcpOrigin, ticketId }) : [];
    const cannotResume = workerFollowUpBlock(cur) === "settled";
    const reviewInstruction = !cur.executionRoute && cur.delegation && report.state === "ready"
      ? cannotResume
        ? "Check the evidence against the acceptance criteria. This worker cannot resume. Use its verified results to finish the requested deliverable directly within your permissions. Report any remaining gap without repeating prior actions."
        : cur.delegation.reworkCount > 0
          ? "One revision has already run. Tell the user about any remaining gap and ask how to proceed."
          : "Check the evidence against the acceptance criteria. For a gap, request at most one in-scope revision on this same task via steer."
      : "";
    // Only a captured delegation binds the acceptance criteria to the
    // execution grant rechecked above. Do not replay the entire assignment.
    const acceptance = !cur.executionRoute && cur.delegation && report.state === "ready" && cur.acceptance
      ? deps.redact?.(cur.acceptance) ?? cur.acceptance : undefined;
    const ext = cur.externalExecution;
    const noStagedFiles = !stagedDiff && (isEffectiveExternalReadOnly(cur)
      || (ext?.workspaceMode === "staged" && ext.stagedDiff?.hasChanges === false));
    // A detached ACP reviewer may continue the ticket, but cannot open
    // or publish assets. Its copy of the text must stand on its own.
    const assetToolsAvailable = !isAcpOrigin || !detached;
    const relayText = formatWorkerRelayMessage(compact({
      ticketId, title, role: cur.memberExecution?.name ?? role, previewOnly: cur.memberExecution?.previewOnly, boardId, reviewTicketId, report, stagedLines, sources, uncertainReason, hasNativeSession,
      acpMainBrain: isAcpOrigin, cannotResume, acceptance, noStagedFiles, ownExecution: cur.executionRoute?.kind === "own",
      assetToolsAvailable, brief: inlineBrief ?? await readOwnExecutionBrief(tx, cur, deps.uploads, deps.redact),
      artifactPreviews: await reportArtifactPreviews(tx, cur, deps.uploads),
    }));
    const peers = others.map(t => {
      const diff = S.hasPendingWorkspaceApply(t) && (t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff);
      return formatWorkerRelayMessage(compact({
        ticketId: t.id, title: t.title, role: t.memberExecution?.name ?? t.role, previewOnly: t.memberExecution?.previewOnly, report: t.latestReport!,
        sources: t.finalRelay?.pendingCitations?.sources, ownExecution: t.executionRoute?.kind === "own",
        noStagedFiles: !diff && (isEffectiveExternalReadOnly(t)
          || (t.externalExecution?.workspaceMode === "staged" && t.externalExecution.stagedDiff?.hasChanges === false)),
        boardId: t.boardId, reviewTicketId: t.reviewTicketId,
        acceptance: t.delegation && t.acceptance ? deps.redact?.(t.acceptance) ?? t.acceptance : undefined,
        stagedLines: diff ? formatStagedDiffRelayLines(diff, { acpMainBrain: isAcpOrigin, ticketId: t.id }) : [],
        acpMainBrain: isAcpOrigin, assetToolsAvailable, hasNativeSession: !!t.externalExecution?.sessionId,
        cannotResume: workerFollowUpBlock(t) === "settled", uncertainReason: t.externalExecution?.uncertainReason,
      }));
    });
    const batchSources = [...sources, ...others.flatMap(t => t.finalRelay?.pendingCitations?.sources ?? [])];
    const suggestions = [...new Set([...searchSuggestions, ...others.flatMap(t => t.finalRelay?.pendingCitations?.searchSuggestions ?? [])])];
    const primary = workerRelayMember(cur, report, key);
    const members = [primary, ...others.map(t => workerRelayMember(t, t.latestReport!, t.finalRelay!.key))];
    const pendingAssets = [...new Set(members.flatMap(m => m.pendingAssets ?? []))];
    const next = preparedAdvance.kind === "ready"
      ? `Hub verified this stage; once your review reply commits without steering or rejecting this task, Hub will automatically start the next authorized stage (${preparedAdvance.memberName}). Do NOT call kulo_dispatch.`
      : preparedAdvance.kind === "blocked"
        ? `Next authorized stage could not be automatically started by Hub (${preparedAdvance.reason}). Do NOT call kulo_dispatch; explain the blocker clearly to the user.`
        : peers.length ? "Review these results together. Reply once, distinguishing completed, pending approval and blocked work." : "";
    const reporter = cur.memberExecution && workspaceMember(st, cur.memberExecution.authorId, (await tx.doc(KuloSettingsDoc)).presentation.agentName);
    const submitted = await submitAutomaticChatInputWithMeta(tx, targetConv, {
      type: "input", content: [relayText, ...peers, reviewInstruction, next, voiceReply && voiceReplyInstructions(voiceReply.delivery)].filter(Boolean).join("\n"), whenBusy: "followUp", requestId,
      entry: {
        kind: S.WorkerRelayEntry.kind,
        data: compact({
          ...(reporter && { workspaceAuthor: { ...workspaceAuthor(reporter, cur.memberExecution?.authorThinkingLevelOverride, cur.memberExecution?.authorThinkingLevelLabel) } }),
          requestId, ...primary,
          workspaceSourceEntryId: source?.sourceEntryId,
          voiceReply, combinedMembers: others.length ? members : undefined, ordinaryRelay: ordinary || undefined,
          title, role, state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
          pendingAssets: pendingAssets.length ? pendingAssets : undefined,
          question: report.question ?? null, sources: batchSources.length ? batchSources : undefined,
          searchSuggestions: suggestions.length ? suggestions : undefined,
        }),
      },
    }, rt.now());
    if (submitted.submissionId !== undefined) {
      await handover?.();
      if (source) registerWorkspaceRun(st, originConvId, source.sourceEntryId, +submitted.submissionId);
    }
    acpRelay = submitted.acpRelay;
    submittedToChat = submitted.submissionId !== undefined;
    const queuedInPaused = !submittedToChat && Boolean(st.pausedChats?.[String(originConvId)]?.some((draft) => draft.requestId === requestId));
    if (!submittedToChat && !queuedInPaused) {
      await deliverFallbackToRoot();
      return undefined;
    }
    receipt.state = submittedToChat ? "submitted" : "pending";
    delete cur.finalRelayPending;
    delete receipt.pendingCitations;
    if (submittedToChat || queuedInPaused) {
      if (ordinary && submittedToChat) recordOrdinaryRelay(st, originConvId, rt.now());
      if (others.length) {
        receipt.combined = others.map((t) => ({
          ticketId: t.id,
          runEpoch: t.runEpoch,
          deliverableRevision: computeDeliverableRevision(t, t.latestReport),
          key: t.finalRelay!.key,
        }));
        for (const t of others) {
          t.finalRelay!.state = submittedToChat ? "submitted" : "pending";
          t.finalRelay!.combinedPrimary = { ticketId: cur.id, runEpoch: cur.runEpoch, requestId };
          delete t.finalRelayPending;
          delete t.finalRelay!.pendingCitations;
        }
        if (submittedToChat) committedPeers = cloneDurable(others);
      }
      if (submittedToChat) committed = cloneDurable(cur);
    }
    return undefined;
  }, ctx);
  if (retryAt !== undefined) {
    if (notifyInline) deps.onInlineCandidateSettled?.(ticketId);
    if (pending.finalRelay?.runEpoch !== runEpoch || notifyInline) deps.onTicketsChanged?.();
    return retryAt;
  }
  // Publish the claim and its receipt together. The push consumer must never see an unclaimed result.
  deps.onTicketsChanged?.();
  if (notifyInline) deps.onInlineCandidateSettled?.(ticketId);
  if (committed) {
    const warn = (operation: string) => (err: unknown) => {
      console.warn("[KuloWorkerRelay]", ticketId, operation, deps.redact?.(String(err)) ?? "failed");
    };
    const current = async (id?: string, relayKey?: string) => {
      let valid = false;
      await rt.commit(async (tx) => {
        valid = id && relayKey ? await isWorkerRelayCommitted(tx, id, relayKey)
          : await isWorkerRelayWakeCurrent(tx, requestId, deliveryConvId);
        return undefined;
      }, ctx);
      return valid;
    };
    if (!usedFallback && waitingReason && await current()) deps.onTicketWaiting?.(ticketId, waitingReason);
    if (submittedToChat && deps.onOriginConversationRelayed && await current()) {
      await deps.onOriginConversationRelayed(deliveryConvId, ctx).catch(warn("watch"));
    }
    if (acpRelay && deps.onAcpMainBrainRelay && await current()) {
      await Promise.resolve(deps.onAcpMainBrainRelay(acpRelay, ctx)).catch(warn("wake"));
    }
    if (!usedFallback) {
      for (const member of [committed, ...committedPeers]) {
        const result = member.latestReport!, memberKey = member.finalRelay!.key;
        const valid = () => current(member.id, memberKey);
        if (deps.onTicketRelayCommitted && await valid()) await deps.onTicketRelayCommitted(member.id, memberKey, ctx);
        if (!member.externalExecution || member.memberExecution || !isVerificationAcceptedForCurrentTicket(member)) continue;
        if (result.state === "ready" && result.proposedFacts?.length && deps.commitProposedFacts && await valid()) {
          await deps.commitProposedFacts(member, result.proposedFacts, ctx).catch(warn("facts"));
        }
        if (deps.retainExternalMemory && await valid()) await deps.retainExternalMemory(member, result, ctx).catch(warn("report"));
      }
    }
  }
}
