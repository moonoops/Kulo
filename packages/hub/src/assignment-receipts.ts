import type { EntryId, Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint, sha256 } from "./capability-helpers.js";
import { assignmentWork, executionRouteCurrent } from "./execution-wait-guard.js";
import { workerRelayKey } from "./scheduler-relay.js";
import type { KuloDurableState } from "./state.js";
import { ContentPublicationEntry } from "./ui-cards.js";

type Ticket = Readonly<TicketRecord>;

export function hasAssignmentPublication(t: Ticket) {
  const r = t.executionRoute;
  return r?.kind === "assignment" && !!r.delivery && !!r.destination && !!r.receipt && r.receipt.runEpoch === t.runEpoch &&
    r.publication?.key === r.receipt.key && r.publication.entryId > 0 && !!t.latestReport?.publicSubmission &&
    r.publication.digest === canonicalFingerprint(t.latestReport.publicSubmission);
}

// Never repair an inconsistent receipt by sending another message.
export async function confirmedAssignmentPublication(tx: Tx, t: Ticket) {
  const r = t.executionRoute;
  if (r?.kind !== "assignment" || !hasAssignmentPublication(t)) return false;
  const e = await tx.entry(r.publication!.entryId as EntryId);
  if (!e || !ContentPublicationEntry.is(e) || e.conversationId !== r.destination!.groupCid ||
      e.data.workspaceAuthor?.id !== t.memberExecution?.memberId || e.data.workspaceSourceEntryId !== r.destination!.sourceEntryId ||
      e.data.assignmentDelivery?.recipient !== t.memberExecution?.authorId) return false;
  const selection = t.latestReport!.publicSubmission!;
  const expected = [...(selection.text ? [sha256(selection.text)] : []), ...selection.files.map(f => f.digest)];
  return e.data.assignmentDelivery?.id === publicationId(t) && e.data.parts.length === expected.length &&
    expected.every((digest, i) => {
      const p = e.data.parts[i]!, file = selection.files[i - (selection.text ? 1 : 0)];
      return e.data.assignmentDelivery?.digests[i] === digest && (file
        ? "assetId" in p && p.assetId === file.id && p.asset?.id === file.id && p.caption === file.caption
        : p.type === "markdown" && sha256(p.text) === digest);
    });
}

// Also used on a foreground reply racing a worker return. Read the
// physical group entry instead of scanning only Kulo's isolated lane.
export async function assignmentDeliveries(tx: Tx, st: Readonly<KuloDurableState>, owner: Ticket) {
  const deliveries = [];
  if (owner.executionRoute?.kind !== "own") return [];
  for (const t of assignmentWork(st, owner).remaining) {
    const r = t.executionRoute;
    if (r?.kind !== "assignment" || !r.delivery) continue;
    const valid = executionRouteCurrent(st, t) && r.receipt?.key === workerRelayKey(t) &&
      r.destination?.groupCid === (st.workspaceLanes?.[owner.originConversationId!]?.groupCid ?? owner.originConversationId) &&
      await confirmedAssignmentPublication(tx, t);
    deliveries.push({ ticket: t, publication: valid ? r.publication : undefined, groupCid: r.destination?.groupCid });
  }
  return deliveries;
}

export function publicationId(t: Ticket) {
  const r = t.executionRoute;
  if (r?.kind !== "assignment") throw new Error("成员交付缺少来源。");
  return canonicalFingerprint([r.destination, r.parentId, r.revision, t.id, t.runEpoch, r.receipt?.key]);
}
