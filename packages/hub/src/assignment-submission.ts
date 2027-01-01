import { redactDeviceInvitationText, redactSensitiveText, type ChatAttachment, type TicketRecord, type WorkerReportRecord } from "@kulo/protocol";
import { requestsChatAttachment } from "./attachment-request.js";
import { compact } from "./core/validation.js";
import type { KuloUploadStore } from "./uploads.js";

type Selection = { public?: boolean; caption?: string };
type Ticket = Readonly<TicketRecord>;

export function safePublicText(t: Ticket, text: string, redact?: (value: string) => string) {
  return text === redactSensitiveText(redactDeviceInvitationText(redact?.(text) ?? text), [], { toolArchive: true })
    && ![t.workspaceDir, t.scratchDir].some(path => path && text.includes(path))
    && !/(?:file:\/\/|\/api\/uploads\/|\[KULO_TOOL_OVERFLOW |\/(?:Users|home|private|var|tmp)\/|[a-z]:\\)/i.test(text);
}

// Check before importing files so a member can correct the selection in place.
// Only uploaded ids from this report can cross the private/public boundary.
export function checkPublicSelection(
  t: Ticket, state: WorkerReportRecord["state"], text: string | undefined, files: readonly Selection[] = [],
  redact?: (value: string) => string,
) {
  const route = t.executionRoute;
  const required = route?.kind === "assignment" && route.delivery && route.destination && !t.memberExecution?.previewOnly && state === "ready";
  const selected = files.filter(f => f.public === true);
  if (!required) {
    if (text !== undefined || selected.length) throw new Error("本次报告没有公开交付授权，请移除 public_text 和文件的 public 标记。");
    return;
  }
  if (!selected.length && requestsChatAttachment(t.goal)) throw new Error("分工要求发送附件，请为要交付的本次文件标记 public=true。");
  if (!selected.length && !text?.trim()) throw new Error("请提供面向原群的 public_text 或给本次应交付的 files 标记 public=true。");
  if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > 4000 || !safePublicText(t, text, redact)))
    throw new Error("公开正文须为不含内部路径和敏感信息的有效文本，最多 4000 字符。");
  if (selected.some(f => f.caption !== undefined && (typeof f.caption !== "string" || f.caption.length > 500 || !safePublicText(t, f.caption, redact))))
    throw new Error("请删除文件说明中的内部路径或敏感信息，最多 500 字符。");
  return true;
}

export function publicSubmission(
  t: Ticket, state: WorkerReportRecord["state"], text: string | undefined, files: readonly Selection[] = [],
  assets: readonly ChatAttachment[] = [], uploads: KuloUploadStore, redact?: (value: string) => string,
): WorkerReportRecord["publicSubmission"] {
  if (!checkPublicSelection(t, state, text, files, redact)) return;
  const ids = new Set<string>();
  return compact({ text: text?.trim(), files: files.flatMap((file, index) => {
    if (file.public !== true) return [];
    const a = assets[index], r = a && uploads.getUpload(a.id)?.record;
    if (!r?.sha256 || r.internalOnly || r.internalKind || !a || r.id !== a.id || t.inputAttachmentIds?.includes(a.id)
        || !safePublicText(t, a.name, redact) || ids.has(a.id)) throw new Error("请核查本次公开文件，必须是独立提交的有效原件。");
    ids.add(a.id);
    return [compact({ id: a.id, digest: r.sha256, caption: file.caption?.trim() || undefined })];
  }) });
}
