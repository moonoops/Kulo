import type { KuloLanguage, TicketRecord, VerificationVerdict } from "@kulo/protocol";
import { chatAttachmentPolicy } from "./attachment-request.js";
import { assignmentWork, executionBindingValid, executionRouteCurrent } from "./execution-wait-guard.js";
import type { KuloDurableState } from "./state.js";
import { hasPendingWorkspaceApply, stagedInfoOf } from "./ticket-card-view.js";
import { isStagedDraft } from "./ticket-handoff.js";
import {
  formatBoundEvidenceRef, isVerificationAcceptedForCurrentTicket, isVerificationBoundToCurrentTicket,
} from "./work-verification.js";

type Ticket = Readonly<TicketRecord>;
type State = Readonly<KuloDurableState>;

export type ExecutionBrief = {
  language?: KuloLanguage;
  runEpoch: number;
  revision: number;
  executor: string;
  request?: string;
  amendment?: string;
  verification: VerificationVerdict | "unavailable" | "outdated";
  originalsVerified: boolean;
  /** Transient, verified text references for this relay only. Never a grant. */
  textOriginals?: { id: string; digest: string }[];
  gaps: string[];
  project: "none" | "staged" | "held" | "applied" | "unknown";
  externalActions: boolean;
  membersAccepted: boolean;
  userStoppedMembers?: string[];
  withholdAttachments: boolean;
  unavailable: string[];
  published: string[];
  memberDeliveries?: { member: string; messageId?: number; files: number; state: "published" | "pending" | "unavailable" }[];
};

export function projectDelivery(t: Ticket): ExecutionBrief["project"] {
  const info = stagedInfoOf(t);
  if (info.appliedAt) return "applied";
  if (isStagedDraft(t)) return "held";
  if (hasPendingWorkspaceApply(t)) return info.active ? "staged" : "unknown";
  if (info.active && !info.diff) return "unknown";
  return "none";
}

// Only the existing criteria and their own evidence types support the statements
// in the brief. A generic success flag or a matching filename is insufficient.
function coversReport(t: Ticket) {
  const v = t.verification, report = t.latestReport;
  if (!v || !report || !isVerificationAcceptedForCurrentTicket(t)) return false;
  const ref = (kind: "grant" | "run" | "report" | "asset" | "overflow", id?: string) =>
    formatBoundEvidenceRef(kind, t.id, t.runEpoch, v.planRevision, v.deliverableRevision, id);
  const evidence = (id: string) => v.criteria.find(c => c.id === id)?.evidenceRefs ?? [];
  const submission = evidence("deliverable_evidence");
  return evidence("authorization_grant").includes(ref("grant")) && evidence("execution_integrity").includes(ref("run"))
    && submission.includes(ref("report"))
    && (report.attachments ?? []).every(a => submission.includes(ref("asset", a.id)))
    && (!report.overflowAsset || submission.includes(ref("overflow", report.overflowAsset.id)));
}

export function ownBriefTarget(st: State, t: Ticket) {
  return t.executionRoute?.kind === "own" && executionBindingValid(t) && executionRouteCurrent(st, t)
    && !!t.workerConversationId && st.conversationToTicket[t.workerConversationId] === t.id;
}

/** Projection only. The caller has checked the live origin and loaded the
 * original references under the same grant. Never edit the signed report. */
export function ownExecutionBrief(st: State, t: Ticket, input: {
  request?: string; amendment?: string; membersCurrent: boolean; language?: KuloLanguage;
  unavailable: string[]; published: string[]; redact: (s: string) => string;
}): ExecutionBrief | undefined {
  const route = t.executionRoute, ext = t.externalExecution, report = t.latestReport;
  if (route?.kind !== "own" || !ownBriefTarget(st, t)) return;
  const project = projectDelivery(t);
  const receipt = isVerificationBoundToCurrentTicket(t) ? t.verification : undefined;
  const gaps = new Set<string>();
  if (!receipt && t.verification) gaps.add("Verification belongs to another version.");
  if (receipt) {
    for (const c of receipt.criteria) {
      if (c.result !== "passed") gaps.add(input.redact(c.gap || c.id + " " + c.result));
    }
    for (const effect of receipt.pendingEffects) gaps.add(input.redact(effect));
  }
  if (input.unavailable.length) gaps.add("An original or internal report is missing, unreadable or has changed.");
  if (t.memberExecution?.previewOnly && (report?.attachments?.length || report?.overflowAsset)) gaps.add("Preview only.");
  if (!input.membersCurrent) gaps.add("Member acceptance is incomplete.");
  if (t.wakePending || t.waiting || report?.question) gaps.add("A follow-up or decision is pending.");
  if (ext?.pendingPermissions?.length || ext?.pendingClarifications?.length) gaps.add("External permission or input is pending.");
  if (t.cleanupPending || ext?.uncertainReason) gaps.add("Execution or cleanup is unconfirmed.");
  if (report?.readOnlyViolation || ext?.readOnlyViolation) gaps.add("Read-only scope violated.");
  if (project === "unknown") gaps.add("Project changes are unconfirmed.");
  if (project === "held") gaps.add("The user declined these changes.");
  if (route.sourceEntryIds.length && input.request === undefined) gaps.add("Original request unavailable.");
  if (route.revision > 1 && !input.amendment) gaps.add("Latest correction unavailable. Check the current request.");
  const accepted = gaps.size === 0 && coversReport(t);
  const verification = accepted ? "accepted" : !receipt && t.verification ? "outdated"
    : receipt && receipt.verdict !== "accepted" ? receipt.verdict : "unavailable";
  const requestedHold = (s?: string) => !!s && chatAttachmentPolicy(s) === "withheld";
  const { remaining, stopped } = assignmentWork(st, t);
  return {
    language: input.language, runEpoch: t.runEpoch, revision: route.revision, executor: input.redact(t.memberExecution!.name || t.role),
    request: input.request, amendment: input.amendment, verification, project, gaps: [...gaps],
    originalsVerified: accepted && !!report?.attachments?.length,
    externalActions: !!t.outwardActions?.some(a => a.runEpoch === t.runEpoch),
    membersAccepted: input.membersCurrent && remaining.length > 0,
    ...(stopped.length && { userStoppedMembers: stopped.map(c => input.redact(c.memberExecution!.name || c.role)) }),
    withholdAttachments: !!(t.memberExecution?.previewOnly || requestedHold(input.request) || requestedHold(input.amendment)
      || t.wakePending || t.cleanupPending || ext?.pendingPermissions?.length || ext?.pendingClarifications?.length
      || ext?.uncertainReason || ext?.readOnlyViolation || report?.readOnlyViolation || !input.membersCurrent),
    unavailable: input.unavailable, published: input.published,
  };
}
