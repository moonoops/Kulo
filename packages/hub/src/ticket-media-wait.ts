import type { ChatAttachment, MediaJob, TicketRecord } from "@kulo/protocol";
import { isTicketUnfinished } from "./state.js";

export function hasMediaWait(t: Readonly<TicketRecord>) {
  const w = t.waiting;
  return (w?.reason === "external" || w?.reason === "user") && !!w.externalJobIds?.length;
}

// A retry after the final detach may still need to dispatch the pending wake.
export function matchesMediaDelivery(t: Readonly<TicketRecord>, jobId: string) {
  if (!jobId || !jobId.trim()) return false;
  const wait = t.waiting;
  if (!wait || (wait.reason !== "external" && wait.reason !== "user")) return false;
  if (wait.externalJobIds?.length) return wait.externalJobIds.includes(jobId);
  if (wait.externalJobIds?.length !== 0 || !t.wakePending || !t.resumePrompt) return false;
  const esc = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`).test(t.resumePrompt);
}

/** Consume each original job once, in the same transaction as its ticket. Completed
 * jobs may be observed before delivery finishes staging the authorized attachments. */
export function reconcileMediaWait(
  t: TicketRecord, jobs: Readonly<Record<string, MediaJob>>, staged: readonly ChatAttachment[], redact: (s: string) => string,
) {
  const wait = t.waiting;
  if (!wait || !hasMediaWait(t) || !isTicketUnfinished(t)) return;
  delete t.wakePending;
  if (wait.cardId || wait.requestId || wait.waitToken || wait.options?.length) return;
  const pending: string[] = [];
  const stagedIds = new Set(staged.map(a => a.id));
  let question: string | undefined;
  for (const id of new Set(wait.externalJobIds)) {
    const job = Object.hasOwn(jobs, id) ? jobs[id] : undefined;
    if (!job || job.id !== id || job.source.ticketId !== t.id || job.source.topicId !== (t.originTopicId ?? "root")) {
      pending.push(id);
      question ??= "无法核对原媒体作业，请先检查任务记录。";
      continue;
    }
    if (job.status === "needs_user" || job.status === "needs_reconciliation") {
      const error = job.error && redact(job.error).replace(/\s+/g, " ").trim().slice(0, 500);
      question ??= "媒体作业需要处理：" + (error || id);
    }
    let line: string;
    if (job.status === "completed" && (job.deliveredAt !== undefined || (job.assets.length && job.assets.every(a => stagedIds.has(a.id))))) {
      const ids = job.assets.map(a => a.id);
      t.resumeAttachmentIds = [...new Set([...(t.resumeAttachmentIds ?? []), ...ids])];
      line = `Media job ${id} completed with asset(s): ${ids.join(", ")}`
        + ". They are staged privately for coordinator review. Reuse them and report their IDs. Do not regenerate or publish them again.";
    } else if (job.status === "failed" || job.status === "stopped") {
      line = `Media job ${id} ${job.status}. Report the result and do not resubmit a paid generation.`;
    } else {
      pending.push(id);
      continue;
    }
    t.resumePrompt = [t.resumePrompt, line].filter(Boolean).join("\n");
  }
  if (pending.length !== wait.externalJobIds!.length) wait.externalJobIds = pending;
  if (question) {
    if (wait.reason !== "user" || wait.detail !== question || t.latestReport?.question !== question) {
      wait.reason = "user";
      wait.detail = question;
      t.latestReport = { state: "blocked", summary: question, question, at: Date.now() };
    }
  } else if (!pending.length) {
    t.wakePending = true;
  }
}
