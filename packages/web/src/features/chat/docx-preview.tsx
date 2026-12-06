import { Fragment, type ReactNode } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import type { PreviewableImage } from "./asset-preview";
import { parseDocxArchive, type DocxInlineRun, type DocxParagraphBlock } from "./docx-parser";
import { fetchOfficeArchive, type ResolvedOfficeImage } from "./office-archive";
import { OfficeImage, OfficeNotice, OfficeTable, PreviewFeedback, useOfficeLightbox, useOfficeLoad } from "./office-preview-shell";
import "./office-preview.css";

function renderRun(run: DocxInlineRun, key: number, openLightbox?: (i: ResolvedOfficeImage) => void): ReactNode {
  if (run.kind === "break") return <br key={key} />;
  if (run.kind === "image") return <OfficeImage key={key} image={run.image} alt={run.alt} onOpen={openLightbox} />;
  let node: ReactNode = run.text;
  if (run.code) node = <code className="rounded bg-surface-secondary px-1 font-mono">{node}</code>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.italic) node = <em>{node}</em>;
  if (run.underline) node = <u>{node}</u>;
  if (run.strike) node = <del>{node}</del>;
  if (run.vertAlign === "superscript") node = <sup>{node}</sup>;
  else if (run.vertAlign === "subscript") node = <sub>{node}</sub>;
  if (run.highlight) node = <mark className="rounded bg-surface-secondary px-0.5">{node}</mark>;
  if (run.href) node = <a className="kulo-chat-prose-link" href={run.href} target="_blank" rel="noopener noreferrer">{node}</a>;
  return <Fragment key={key}>{node}</Fragment>;
}

function renderParagraph(b: DocxParagraphBlock, key: number, openLightbox?: (i: ResolvedOfficeImage) => void): ReactNode {
  const cls = [
    "kulo-docx-p",
    b.shaded && "rounded-lg border-s-[3px] border-border bg-surface-secondary px-3 py-2",
    b.list && "min-w-0 flex-1",
  ].filter(Boolean).join(" ");
  const p = <p className={cls} data-role={b.role} data-align={b.align}>{b.runs.map((r, i) => renderRun(r, i, openLightbox))}</p>;
  if (!b.list) return <Fragment key={key}>{p}</Fragment>;
  return (
    <div key={key} className="kulo-docx-list-row flex items-start gap-2" data-level={b.list.level} style={b.list.level ? { paddingInlineStart: b.list.level * 16 } : undefined}>
      <span className="min-w-4 shrink-0 select-none text-muted tabular-nums" aria-hidden="true">{b.list.ordered ? `${b.list.ordinal ?? 1}.` : "•"}</span>
      {p}
    </div>
  );
}

export default function DocxPreview({ asset, onPreviewImage }: { asset: ChatAttachment; onPreviewImage?: (image: PreviewableImage) => void }) {
  useI18n();
  const { data: doc, error, retry } = useOfficeLoad(
    [asset.id],
    async (sig, reg) => parseDocxArchive(await fetchOfficeArchive(asset.id, sig), reg, undefined, sig),
    { fallbackError: tr("文档预览失败", "Unable to preview document"), withMedia: true },
  );
  const openLightbox = useOfficeLightbox(doc?.images, onPreviewImage);
  if (error) return <PreviewFeedback error={error.message} retryable={error.retryable} onRetry={retry} />;
  if (!doc) return <PreviewFeedback loadingText={tr("正在加载文档", "Loading document")} />;

  return (
    <div className="kulo-docx-preview bg-surface-secondary p-4">
      <article className="kulo-docx-paper kulo-office-card mx-auto flex flex-col gap-3 rounded-xl border border-border bg-surface" aria-label={asset.name}>
        {doc.headerText && <p className="m-0 break-words border-b border-separator pb-2 text-xs text-muted">{doc.headerText}</p>}
        {!doc.blocks.length ? <p className="m-0 px-4 py-6 text-center text-sm text-muted">{tr("空文档", "Empty document")}</p> : doc.blocks.map((block, i) => (
          block.kind === "page-break" ? <hr key={i} className="my-3 h-px border-0 border-t border-dashed border-border" />
            : block.kind === "paragraph" ? renderParagraph(block, i, openLightbox)
            : <OfficeTable key={i} rows={block.rows} isHeader={(c) => c.isHeader} isShaded={(c) => Boolean(c.shaded)} renderCell={(c) => c.paragraphs.map((p, j) => renderParagraph(p, j, openLightbox))} />
        ))}
        {doc.omittedImages > 0 && <OfficeNotice>{tr("部分图片超出预览体积预算已省略。", "Some images were omitted to stay within preview limits.")}</OfficeNotice>}
        {doc.truncatedBlocks && <OfficeNotice>{tr(`仅预览前 ${doc.blocks.length} 个内容块，完整文档请下载或在默认应用打开。`, `Showing first ${doc.blocks.length} blocks. Download or open in default app for the full document.`)}</OfficeNotice>}
        {doc.footerText && <p className="m-0 break-words border-t border-separator pt-2 text-xs text-muted">{doc.footerText}</p>}
      </article>
    </div>
  );
}
