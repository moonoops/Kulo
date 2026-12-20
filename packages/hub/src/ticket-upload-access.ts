import { ProjectError } from "./projects.js";
import type { TicketReviewScope } from "./ticket-review.js";
import { canUseUploadSource } from "./upload-access.js";
import type { KuloUploadStore } from "./uploads.js";

export function ticketInputUpload(
  scope: TicketReviewScope, uploads: KuloUploadStore, id: string, principalId?: string,
) {
  const forbidden = () => new ProjectError(403, "attachment_forbidden", "无权引用此附件。");
  const file = uploads.getUpload(id, (record) => {
    if (canUseUploadSource(scope, record) === false) throw forbidden();
  });
  if (!file) throw new ProjectError(400, "attachment_not_found", "附件不存在或已失效。");
  if (principalId && !uploads.canReadUpload(id, principalId)) throw forbidden();
  return file;
}
