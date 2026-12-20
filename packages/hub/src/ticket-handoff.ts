import type { TicketRecord, TicketHandoffView } from "@kulo/protocol";
import { compact } from "./core/validation.js";

export function ticketHandoff(t: Readonly<TicketRecord>): TicketHandoffView | undefined {
  const d = t.delegation;
  if (!d) return;
  const ext = t.externalExecution;
  const reviewed = d.review?.runEpoch === t.runEpoch;
  const permission = Boolean(ext?.pendingPermissions?.length);
  const clarification = Boolean(ext?.pendingClarifications?.length);
  const pending = Boolean((ext?.workspaceMode === "staged" && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges)
    || (t.workspaceStaging?.mode === "staged" && !t.workspaceStaging.appliedAt && !t.workspaceStaging.discardedAt && t.workspaceStaging.stagedDiff?.hasChanges));
  const applied = Boolean(ext?.stagedAppliedAt || t.workspaceStaging?.appliedAt);
  const stopped = t.status === "stopped" || t.status === "closed";
  const uncertain = ext?.uncertainReason || (d.admission?.runEpoch === t.runEpoch && !d.admission.acceptedAt && Boolean(ext?.runId));
  const stage: TicketHandoffView["stage"] = stopped ? (t.cleanupPending ? "stopping" : "stopped")
    : permission ? "needs_permission" : clarification ? "needs_input"
    : t.status === "failed" ? "failed" : t.status === "ready"
      ? pending ? "staged" : applied ? "applied" : reviewed || t.deliveryClaim === "claimed_inline" || (!t.relayAssistant?.mainBrain && t.finalRelay?.state === "submitted") ? "delivered" : "reviewing"
      : uncertain ? "verifying" : t.status === "running" ? "running"
        : t.status === "queued" || t.waiting?.reason === "time" ? "queued" : "needs_input";
  const actions: TicketHandoffView["actions"] = ["inspect"];
  if (t.originTopicId) actions.push("open_origin");
  if (!stopped) {
    if (pending && t.status === "ready") actions.push("diff", "apply", "discard");
    else if (permission) actions.push("authorize");
    else if (clarification || stage === "needs_input") actions.push("answer");
    else if (stage !== "verifying") actions.push("steer");
    if (stage === "reviewing" || (t.status !== "ready" && t.status !== "failed")) actions.push("stop");
  }
  return compact({
    stage, actions, runEpoch: t.runEpoch, reworkCount: d.reworkCount,
    owner: d.owner.modelId || d.owner.provider, executor: ext?.binding.kind ?? t.role,
    confirmedModelId: ext?.confirmedModelId && (!ext.modelRequirement || ext.modelRequirement.modelId === ext.confirmedModelId)
      ? ext.confirmedModelId : undefined,
    evidence: reviewed ? "reviewed" as const : t.latestReport?.state === "ready" ? "reported" as const : "unverified" as const,
  });
}

/** A ticket detail is a public projection. Do not copy private binding snapshots
 * or a client account reference into snapshots, tool results or task links. */
export function projectHandoff(t: TicketRecord) {
  const view = ticketHandoff(t);
  if (view) t.handoff = view;
  delete t.delegation;
  delete t.relayAssistant;
  if (t.externalExecution?.modelRequirement) {
    t.externalExecution.requestedModelId = t.externalExecution.modelRequirement.modelId;
    delete t.externalExecution.modelRequirement;
  }
  return t;
}
