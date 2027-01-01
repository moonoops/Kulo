import { HUB_REMOTE_ENV_ID, isHubRemoteAgentBinding, isSupportedExternalAgentKind, type TicketRecord, type TicketHandoffView } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import {
  isTicketDeliverablePublished, isVerificationAcceptedForCurrentTicket,
  isVerificationBoundToCurrentTicket, stripInternalVerificationMeta,
} from "./work-verification.js";

export function hasNonResumableWorker(t: Readonly<TicketRecord>) {
  const b = t.externalExecution?.binding;
  return b?.capabilities?.resume === false && isSupportedExternalAgentKind(b.kind)
    && t.envId !== HUB_REMOTE_ENV_ID && !isHubRemoteAgentBinding(b);
}

// An Env steer is deferred to the next run. The card and command handler
// must agree on whether the follow-up can actually reach this session.
export function workerFollowUpBlock(t: Readonly<TicketRecord>) {
  if (!hasNonResumableWorker(t)) return;
  if (t.status === "running" || t.status === "pausing") return "active";
  if (!t.externalExecution?.sessionId) return;
  if (t.status === "ready" || t.status === "failed") return "settled";
  if (t.status === "waiting" && t.waiting?.reason === "quota") return "settled";
  if (t.status === "waiting" && !t.activeTaskId && (t.externalExecution.uncertainReason ||
    (t.finalRelay?.runEpoch === t.runEpoch && t.latestReport?.state === "blocked" && !t.waiting?.requestId && !t.waiting?.cardId && !t.waiting?.waitToken))) {
    return "settled";
  }
}

// A refusal ends the request, not the lifetime of its isolated workspace.
// Scheduling and cleanup still account for the unmerged files.
export function isStagedDraft(t: Readonly<TicketRecord>) {
  const r = t.stagedReview;
  if (!r?.declinedAt || r.runEpoch !== t.runEpoch || t.status !== "ready") return false;
  const e = t.externalExecution, w = t.workspaceStaging;
  const diff = e?.workspaceMode === "staged" && !e.stagedAppliedAt ? e.stagedDiff
    : !e && w?.mode === "staged" && !w.appliedAt && !w.discardedAt ? w.stagedDiff : undefined;
  return !!diff?.hasChanges;
}

export function ticketHandoff(t: Readonly<TicketRecord>): TicketHandoffView | undefined {
  const d = t.delegation;
  if (!d) return;
  const ext = t.externalExecution;
  const relayViewed = d.review?.runEpoch === t.runEpoch;
  const relayDelivered = t.finalRelay?.runEpoch === t.runEpoch
    && (t.finalRelay.state === "submitted" || (t.finalRelay.state === "inline" && t.deliveryClaim === "claimed_inline"));
  const verifiedAccepted = isVerificationAcceptedForCurrentTicket(t);
  const deliverablePublished = isTicketDeliverablePublished(t);
  const verificationVerdict = isVerificationBoundToCurrentTicket(t) ? t.verification!.verdict : undefined;
  const permission = Boolean(ext?.pendingPermissions?.length);
  const clarification = Boolean(ext?.pendingClarifications?.length);
  const pending = Boolean((ext?.workspaceMode === "staged" && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges)
    || (t.workspaceStaging?.mode === "staged" && !t.workspaceStaging.appliedAt && !t.workspaceStaging.discardedAt && t.workspaceStaging.stagedDiff?.hasChanges));
  const applied = Boolean(ext?.stagedAppliedAt || t.workspaceStaging?.appliedAt);
  const stopped = t.status === "stopped" || t.status === "closed";
  // A disconnect remains on the receipt after the worker is closed. Once
  // settlement has parked a question for the user, "verifying" would hide
  // both that question and its reply control. Never resume the run here.
  const relayed = t.finalRelay?.runEpoch === t.runEpoch && t.finalRelay.state !== "pending";
  // Earlier hosts could park a completed run before its relay, advancing
  // the epoch once. Match the actual accepted run before offering a reply.
  const parked = !t.finalRelay && d.admission?.acceptedAt && d.admission.runId === ext?.runId
    && d.admission.runEpoch + 1 === t.runEpoch;
  const awaitingDecision = t.status === "waiting" && t.waiting?.reason === "user" && t.latestReport?.state === "blocked"
    && t.activeTaskId === undefined && !t.cleanupPending && !t.wakePending && (relayed || parked);
  const uncertain = (ext?.uncertainReason && !awaitingDecision)
    || (d.admission?.runEpoch === t.runEpoch && !d.admission.acceptedAt && Boolean(ext?.runId));
  const stage: TicketHandoffView["stage"] = stopped ? (t.cleanupPending ? "stopping" : "stopped")
    : permission ? "needs_permission" : clarification ? "needs_input"
    : t.status === "failed" ? "failed" : t.status === "ready"
      ? pending ? "staged" : applied ? "applied" : (verifiedAccepted && relayDelivered && relayViewed && deliverablePublished) ? "delivered" : "reviewing"
      : uncertain ? "verifying" : t.status === "running" ? "running"
        : t.status === "queued" || t.waiting?.reason === "time" ? "queued" : "needs_input";
  const actions: TicketHandoffView["actions"] = ["inspect"];
  if (t.originTopicId) actions.push("open_origin");
  if (!stopped) {
    if (pending && t.status === "ready") {
      actions.push("diff", "apply", "discard");
      if (!permission && !clarification && !workerFollowUpBlock(t)) actions.push("steer");
    }
    else if (permission) actions.push("authorize");
    else if (clarification) actions.push("answer");
    else if (stage !== "verifying" && !workerFollowUpBlock(t)) actions.push(stage === "needs_input" ? "answer" : "steer");
    if (stage === "reviewing" || (t.status !== "ready" && t.status !== "failed")) actions.push("stop");
  }
  return compact({
    stage, actions, runEpoch: t.runEpoch, reworkCount: d.reworkCount, stagedDraft: isStagedDraft(t) || undefined,
    owner: d.owner.modelId || d.owner.provider, executor: t.memberExecution?.name ?? ext?.binding.kind ?? t.role,
    confirmedModelId: ext?.confirmedModelId && (!ext.modelRequirement || ext.modelRequirement.modelId === ext.confirmedModelId)
      ? ext.confirmedModelId : undefined,
    verificationVerdict,
    evidence: verifiedAccepted && relayViewed
      ? "reviewed" as const
      : (t.latestReport?.state === "ready" && verificationVerdict !== "unverifiable")
        ? "reported" as const
        : "unverified" as const,
  });
}

/** A ticket detail is a public projection. Do not copy private binding snapshots
 * or a client account reference into snapshots, tool results or task links. */
export function projectHandoff(t: TicketRecord) {
  const view = ticketHandoff(t);
  if (view) t.handoff = view;
  if (t.memberExecution && t.externalExecution) t.externalExecution.instructions = "";
  delete t.memberExecution;
  delete t.executionContextGrant;
  delete t.executionRoute;
  delete t.memberUpdates;
  delete t.delegation;
  delete t.relayAssistant;
  delete t.stagedReview;
  stripInternalVerificationMeta(t);
  if (t.externalExecution?.modelRequirement) {
    t.externalExecution.requestedModelId = t.externalExecution.modelRequirement.modelId;
    delete t.externalExecution.modelRequirement;
  }
  return t;
}
