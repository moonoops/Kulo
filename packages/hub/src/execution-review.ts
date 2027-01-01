import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { stagedInfoOf } from "./ticket-card-view.js";
import { hasPendingWorkspaceApply } from "./state.js";
import type { KuloUploadStore } from "./uploads.js";

type Ticket = Readonly<TicketRecord>;

/** A frozen diff from this exact report, never a file path supplied by the reviewer. */
export function reviewDiff(parent: Ticket, child: Ticket, redact: (s: string) => string) {
  if (!hasPendingWorkspaceApply(child) || !parent.projectId || parent.projectId !== child.projectId ||
      parent.directoryId !== child.directoryId || parent.grantRevision !== child.grantRevision) return;
  const diff = stagedInfoOf(child).diff;
  if (!diff?.hasChanges) return;
  const withheld = !!(diff.sensitivePaths?.length || diff.autoExecPaths?.length);
  const preview = withheld ? "" : redact(diff.unifiedPreview);
  return compact({
    digest: diff.digest, added: diff.added.length, modified: diff.modified.length, deleted: diff.deleted.length,
    conflicts: diff.conflictFiles.length, withheld, preview: withheld ? undefined : preview.slice(0, 8000),
    truncated: diff.truncated || preview.length > 8000,
  });
}

/** An epoch, a new upload id and a different timestamp do not show progress. */
export function revisionEvidence(ticket: Ticket, feedback: string, uploads: Pick<KuloUploadStore,"getUpload">, now: number) {
  const route = ticket.executionRoute, report = ticket.latestReport;
  if (route?.kind !== "assignment" || !report || hasPendingWorkspaceApply(ticket) ||
      ticket.quotaPause || ticket.recovery?.state === "exhausted" ||
      (ticket.recovery?.deadlineAt !== undefined && ticket.recovery.deadlineAt <= now)) {
    throw new KuloHttpError(409, "assignment_review_blocked", "请先核实待确认改动、资源授权或已到期的任务，不能自动重做。");
  }
  const files = [...(report.attachments ?? []), ...(report.overflowAsset ? [report.overflowAsset] : [])];
  const evidence = canonicalFingerprint({
    body: files.length ? undefined : (report.deliverable || report.summary).trim(),
    ...(report.publicSubmission && { publicText: report.publicSubmission.text,
      selected: report.publicSubmission.files.map(({ digest, caption }) => ({ digest, caption })) }),
    files: files.map(file => {
      const record = uploads.getUpload(file.id)?.record;
      if (!record?.sha256 || record.size !== file.size) throw new KuloHttpError(409, "assignment_review_blocked", "无法核实原成果版本。");
      return record.sha256;
    }).sort(),
  });
  const previous = route.history?.filter(h => h.outcome === "revise") ?? [];
  const normalize = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}]+/gu, "").toLowerCase();
  if (previous.some(h => h.evidence === evidence && normalize(h.feedback) === normalize(feedback)) ||
      previous.filter(h => h.evidence === evidence).length >= 2) {
    throw new KuloHttpError(409, "assignment_no_progress", "相同成果没有实质进展。请改用其他已授权的方法，或说明阻塞。");
  }
  return evidence;
}
