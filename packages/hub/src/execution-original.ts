import { isUtf8 } from "node:buffer";
import { redactDeviceInvitationText, redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { errCode, sha256 } from "./capability-helpers.js";
import { ticketResultReview, type TicketReviewScope } from "./ticket-review.js";
import { ProjectError } from "./projects.js";
import { assertMediaSourcePolicy, conversationUploadScope } from "./upload-access.js";
import { isTextMime, UploadError, type KuloUploadStore } from "./uploads.js";
type Ticket = Readonly<P.TicketRecord>;

// Inspect UTF-8 content even when an external producer declares a binary MIME type.
export function needsMask(bytes: Buffer, mimeType: string, known: readonly string[], invalid?: (message: string) => never) {
  if (!isUtf8(bytes) || bytes.includes(0)) {
    if (isTextMime(mimeType)) return invalid?.("文件不是有效的 UTF-8 文本，无法安全提供原件。") ?? true;
    return known.some(secret => secret && bytes.includes(secret));
  }
  const source = bytes.toString("utf8");
  return redactDeviceInvitationText(source) !== source ||
    redactSensitiveText(source, known, { toolArchive: true, preserveOffsets: true }) !== source;
}

// The pending relay is intentionally not a public upload grant. Recheck the
// selected producer and the original bytes without binding any new scope.
export function allowedOriginalScopes(producer: Ticket, id: string) {
  const allowed = new Set([`ticket:${producer.id}`, `conversation:${producer.originConversationId}`, `conversation:${producer.workerConversationId}`]);
  const route = producer.executionRoute;
  if (route?.kind === "assignment" && route.destination && route.publication?.key && route.publication.key === route.receipt?.key &&
      producer.latestReport?.publicSubmission?.files.some(a => a.id === id)) allowed.add(`conversation:${route.destination.groupCid}`);
  return allowed;
}

export function originalUpload(
  scope: TicketReviewScope, owner: Ticket, producer: Ticket, file: P.ChatAttachment | P.OverflowReportAsset,
  uploads?: KuloUploadStore,
) {
  if (typeof uploads?.getUpload !== "function" || typeof uploads.readUploadBytes !== "function"
    || owner.inputAttachmentIds?.includes(file.id) || producer.inputAttachmentIds?.includes(file.id)
    || ticketResultReview(scope, producer)) return;
  const source = `ticket:${producer.id}`, allowed = allowedOriginalScopes(producer, file.id);
  try {
    assertMediaSourcePolicy(scope, { ticketId: owner.id });
    assertMediaSourcePolicy(scope, { ticketId: producer.id });
    const loaded = uploads.getUpload(file.id), r = loaded?.record;
    if (!loaded || !r || !r.sha256 || !r.size || r.internalKind || r.id !== file.id || r.size !== file.size || r.name !== file.name
        || !r.referenceScopes?.includes(source) || r.referenceScopes.some(s => !allowed.has(s))) return;
    if ("kind" in file) {
      const device = producer.androidDeviceIds ?? (producer.executionDomain === "android" ? [producer.envId] : []);
      if (!r.ownerId || !(r.ownerId === `agent:${producer.workerConversationId}` || device.includes(r.ownerId)
          || producer.externalExecution && r.ownerId === `remote-agent:${producer.externalExecution.binding.kind}`)) return;
      if (owner.id !== producer.id && !producer.latestReport?.attachments?.some(a => a.id === file.id &&
          a.size === file.size && a.kind === file.kind && a.mimeType === file.mimeType)) return;
      if (r.internalOnly || file.kind !== r.kind || file.mimeType !== r.mimeType ||
          file.url !== "/api/uploads/" + encodeURIComponent(file.id)) return;
    } else if (!r.internalOnly || r.mimeType !== "text/markdown" || r.ownerId !== `agent:${owner.workerConversationId}`) return;
    assertMediaSourcePolicy(scope, { projectId: r.sourceProjectId });
    return { loaded, digest: r.sha256 };
  } catch (error) {
    if (error instanceof ProjectError || error instanceof UploadError ||
        ["ENOENT", "EACCES", "EPERM", "ELOOP", "ENOTDIR", "EISDIR", "ESTALE"].includes(errCode(error))) return;
    throw error;
  }
}

export function originalEvidence(
  scope: TicketReviewScope, owner: Ticket, producer: Ticket, file: P.ChatAttachment | P.OverflowReportAsset,
  uploads?: KuloUploadStore,
) {
  if (!uploads) return;
  const source = originalUpload(scope, owner, producer, file, uploads);
  if (!source) return;
  const { loaded, digest } = source;
  const origin = `conversation:${owner.originConversationId}`;
  try {
    const bytes = uploads.readUploadBytes(loaded);
    if (bytes.length === loaded.record.size && sha256(bytes) === digest) {
      return { digest, bytes, inChat: !!loaded.record.referenceScopes?.includes(origin) && conversationUploadScope(scope)(origin) };
    }
  } catch (error) {
    if (error instanceof ProjectError || error instanceof UploadError ||
        ["ENOENT", "EACCES", "EPERM", "ELOOP", "ENOTDIR", "EISDIR", "ESTALE"].includes(errCode(error))) return;
    throw error;
  }
}
