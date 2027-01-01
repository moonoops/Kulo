import { confirmedAssignmentPublication, publicationId } from "./assignment-receipts.js";
import type { ConversationId, EntryId, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { MessagePart, TicketRecord } from "@kulo/protocol";
import { executionDeliveryHeld, publicationHold } from "./execution-hold.js";
import { safePublicText } from "./assignment-submission.js";
import { chatAttachmentPolicy } from "./attachment-request.js";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { canonicalFingerprint, sha256 } from "./capability-helpers.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { ProjectError } from "./projects.js";
import { chatRoutingData } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import { originalEvidence, needsMask } from "./execution-original.js";
import { currentAmendment } from "./execution-wait-guard.js";
import { privateMetadata } from "./orchestrator-tool-overflow.js";
import { publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { isStagedDraft } from "./ticket-handoff.js";
import { hasPendingWorkspaceApply, type KuloDurableState } from "./state.js";
import { ticketReviewScope } from "./ticket-review.js";
import { ContentPublicationEntry, type ContentPublicationData } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";
import { workspaceAuthor, workspaceMember, workspaceTopic } from "./workspace-context.js";
import { workspaceTicketSource } from "./workspace-ticket-source.js";
import { recordWorkspaceChange } from "./workspace-watch.js";

type Ticket = Readonly<TicketRecord>;

// Resolve the physical group from the *user* message, even when Kulo is
// running in an isolated lane. The worker supplies neither address nor author.
export async function assignmentDestination(tx: Tx, st: Readonly<KuloDurableState>, parent: Ticket, child: Ticket, delivery: "on_ready" | "on_accept") {
  const m = child.memberExecution, owner = parent.executionRoute;
  if (!m || m.previewOnly || m.authorId !== "kulo" || !m.sourceEntryId || owner?.kind !== "own" ||
      !owner.sourceEntryIds.includes(m.sourceEntryId) || parent.memberExecution?.sourceEntryId !== m.sourceEntryId ||
      parent.projectId !== child.projectId || parent.wakePending || parent.userStop || child.userStop) return;
  const source = await workspaceTicketSource(tx, st, child);
  if (!source) return;
  const topic = workspaceTopic(st, source.groupCid), group = topic?.collaboration;
  if (!topic || topic.id === "root" || topic.conversationId !== source.groupCid || topic.archived || topic.deletedAt != null ||
      !group || group.kind === "direct" || group.enabled === false || !group.members.includes(m.memberId) || !group.members.includes(m.authorId)) return;
  if (group.kind === "item") {
    const parentTopic = group.parentId && st.topics?.[group.parentId];
    if (!parentTopic || parentTopic.archived || parentTopic.deletedAt != null ||
        ![m.authorId, m.memberId].every(id => parentTopic.collaboration?.members.includes(id))) return;
  }
  try { await chatProjectScope(tx, topic, undefined, source.projectScope); }
  catch (err) { if (err instanceof ProjectError) return; throw err; }
  const actual = await tx.entry(source.sourceEntryId as EntryId);
  if (!actual || privateMetadata(actual.data) || marksPrivateHealthTurn(actual)) return;
  const original = chatRoutingData(actual);
  if (original.requestId?.startsWith("kulo:") || original.text === undefined) return;
  const amendment = currentAmendment(parent);
  if (owner.revision > 1 && !amendment) return;
  const intent = amendment ?? original.text;
  if (publicationHold(intent) || (child.latestReport?.publicSubmission?.files.length && chatAttachmentPolicy(intent) === "withheld")
      || await executionDeliveryHeld(tx, st, parent, source.groupCid, source.sourceEntryId, "delivery", child)) return;
  return { ...source, audience: canonicalFingerprint([topic.id, topic.assistantRevision, [...group.members].sort(), m.memberId,
    m.grantKey, delivery, parent.id, owner.revision, parent.grantRevision, child.grantRevision, original.text, amendment]) };
}

function unresolved(t: Ticket) {
  const ext = t.externalExecution;
  return t.cleanupPending || ext?.uncertainReason || ext?.pendingPermissions?.length || ext?.pendingClarifications?.length ||
    ext?.readOnlyViolation || t.latestReport?.readOnlyViolation || hasPendingWorkspaceApply(t) || isStagedDraft(t);
}

/** One atomic group message, public upload grants and receipt. There is no
 * partially successful file send to replay. A retry reads the existing entry. */
export async function publishAssignment(
  tx: Tx, st: KuloDurableState, owner: Ticket, t: TicketRecord, uploads: KuloUploadStore, now: number,
  redact?: (value: string) => string, known: readonly string[] = [],
): Promise<string | undefined> {
  const error = await attemptPublication(tx, st, owner, t, uploads, now, redact, known);
  const r = t.executionRoute;
  if (r?.kind === "assignment" && r.delivery) {
    if (error) r.deliveryError = error;
    else delete r.deliveryError;
  }
  return error;
}

async function attemptPublication(
  tx: Tx, st: KuloDurableState, owner: Ticket, t: TicketRecord, uploads: KuloUploadStore, now: number,
  redact?: (value: string) => string, known: readonly string[] = [],
): Promise<string | undefined> {
  const r = t.executionRoute, m = t.memberExecution, report = t.latestReport;
  if (r?.kind !== "assignment" || !r.destination || !m || !r.receipt || r.receipt.runEpoch !== t.runEpoch ||
      r.receipt.key !== workerRelayKey(t) || r.parentId !== owner.id ||
      (r.delivery !== "on_ready" && !(r.delivery === "on_accept" && r.accepted?.key === r.receipt.key)))
    return "当前版本未获发表授权或仍待验收。";
  if (r.publication?.key === r.receipt.key)
    return await confirmedAssignmentPublication(tx, t) ? undefined : "发表凭据与原消息不符，请核对原群。";
  if (!isVerificationAcceptedForCurrentTicket(t) || unresolved(t) || unresolved(owner) || t.waiting || t.wakePending ||
      (owner.status !== "running" && owner.status !== "queued" && !(owner.status === "waiting" && owner.waiting?.reason === "members")) ||
      !await isWorkerRelayOriginCurrent(tx, owner) || !await isWorkerRelayOriginCurrent(tx, t))
    return "执行尚未核实或原授权已变化。";
  const destination = await assignmentDestination(tx, st, owner, t, r.delivery);
  const member = workspaceMember(st, m.memberId);
  if (!destination || !member || canonicalFingerprint(destination) !== canonicalFingerprint(r.destination))
    return "原请求、群成员或交付权限已变化。";
  const submission = report?.publicSubmission;
  if (!submission || !submission.text && !submission.files.length) return "缺少成员的公开正文或原件，请打回补充。";
  const { groupCid, sourceEntryId, projectScope } = destination;
  const id = publicationId(t), parts: MessagePart[] = [], digests: string[] = [], lines: string[] = [];
  if (submission.text) {
    if (!safePublicText(t, submission.text, redact)) return "正文含敏感信息，未发表。";
    parts.push({ partId: id + ":text", type: "markdown", text: submission.text });
    digests.push(sha256(submission.text));
    lines.push(submission.text);
  }
  const scope = await ticketReviewScope(tx);
  for (const file of submission.files) {
    const a = report.attachments?.find(item => item.id === file.id);
    const original = a && originalEvidence(scope, owner, t, a, uploads);
    if (!a || !original || original.digest !== file.digest || !safePublicText(t, a.name, redact) ||
        file.caption && !safePublicText(t, file.caption, redact)) return "公开文件不可用、已更改或含敏感信息。";
    if (needsMask(original.bytes, a.mimeType, known)) return "公开文件含敏感信息或无法安全读取，请修订。";
    const { id: assetId, name, size, kind, mimeType, url, width, height, duration } = a;
    const asset = compact({ id: assetId, name, size, kind, mimeType, url, width, height, duration });
    parts.push(compact({ partId: id + ":" + assetId, type: kind, assetId, asset, caption: file.caption }));
    digests.push(file.digest);
    lines.push(file.caption ? name + " · " + file.caption : name);
  }
  const grants = await tx.doc(ChatAttachmentGrantsDoc);
  const entry = await tx.appendEntry(ContentPublicationEntry, groupCid as ConversationId, {
    data: compact({
      parts, fallbackText: lines.join("\n"), createdAt: now, projectScope, memoryScope: await publicationMemoryScopeInTx(tx),
      workspaceAuthor: workspaceAuthor(member, m.thinkingLevelOverride, m.thinkingLevelLabel), workspaceSourceEntryId: sourceEntryId,
      workspaceParallel: true, source: { conversationId: groupCid, callId: "member:" + id },
      assignmentDelivery: compact({ id, digests, recipient: m.authorId, supersedes: r.publication?.entryId }),
    }) as unknown as ContentPublicationData & JsonObject,
  });
  const ref = `conversation:${groupCid}`;
  for (const file of submission.files) {
    const list = grants.byAsset[file.id] ?? [];
    if (!list.includes(ref)) grants.byAsset[file.id] = [...list, ref];
  }
  if (submission.files.length) r.postedFiles = [...(r.postedFiles ?? []),
    ...submission.files.map(({ id, digest }) => ({ id, digest, entryId: +entry.id }))];
  r.publication = { key: r.receipt.key, entryId: +entry.id, publishedAt: now, digest: canonicalFingerprint(submission) };
  // Subscriptions follow the original recipient. A member post updates
  // that request, but only the owner's return can close it.
  recordWorkspaceChange(st, groupCid, m.authorId, sourceEntryId, +entry.id, false);
}
