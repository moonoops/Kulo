import { Button, Disclosure } from "@heroui/react";
import { useState, type KeyboardEvent } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { PreviewableImage } from "./asset-preview";
import { fetchOfficeArchive } from "./office-archive";
import {
  OfficeImage, OfficeNotice, OfficePagerToolbar, OfficeTable, PreviewFeedback,
  useOfficeLightbox, useOfficeLoad, usePageScrollReset,
} from "./office-preview-shell";
import { PptxDeckSession } from "./pptx-parser";
import "./office-preview.css";

export default function PptxPreview({ asset, onPreviewImage }: { asset: ChatAttachment; onPreviewImage?: (image: PreviewableImage) => void }) {
  useI18n();
  const [page, setPage] = useState(1);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const { data: session, error, setError, retry } = useOfficeLoad(
    [asset.id],
    async (sig, reg) => {
      setPage(1);
      return PptxDeckSession.open(await fetchOfficeArchive(asset.id, sig), reg, undefined, sig);
    },
    { fallbackError: tr("演示文稿预览失败", "Unable to preview presentation"), withMedia: true },
  );
  const { data: slide, loading } = useOfficeLoad(
    [session, page],
    (sig) => session!.loadSlide(page - 1, sig),
    { enabled: Boolean(session), fallbackError: tr("幻灯片加载失败", "Unable to load slide"), onError: setError },
  );
  usePageScrollReset(container, page);
  const openLightbox = useOfficeLightbox(slide?.images, onPreviewImage);
  if (error) return <PreviewFeedback error={error.message} retryable={error.retryable} onRetry={retry} />;
  if (!session) return <PreviewFeedback loadingText={tr("正在加载幻灯片", "Loading presentation")} />;

  const total = session.meta.slideCount;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if ((e.key === "ArrowLeft" && page > 1) || (e.key === "ArrowRight" && page < total)) {
      e.preventDefault();
      setPage((cur) => cur + (e.key === "ArrowLeft" ? -1 : 1));
    }
  };

  return (
    <div ref={setContainer} className="min-w-0 outline-none" role="region" aria-label={tr(`演示文稿第 ${page} 页`, `Slide ${page}`)} tabIndex={0} onKeyDown={onKeyDown}>
      <OfficePagerToolbar
        ariaLabel={tr("幻灯片翻页控制", "Slide navigation")}
        className="kulo-pptx-toolbar sticky top-0 z-[2] flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface p-2"
        controlsClassName="kulo-pptx-controls flex items-center gap-1" labelClassName="text-xs text-muted tabular-nums whitespace-nowrap"
        page={page} total={total} prevLabel={tr("上一页", "Previous slide")} nextLabel={tr("下一页", "Next slide")}
        pageLabel={tr(`第 ${page} 页 / 共 ${total} 页`, `Slide ${page} / ${total}`)} onPage={setPage}
        right={session.meta.truncatedSlides && <span className="text-xs text-muted tabular-nums whitespace-nowrap">{tr(`仅预览前 ${total} 页`, `First ${total} slides`)}</span>}
      />
      {loading || !slide ? <PreviewFeedback loadingText={tr("正在加载幻灯片", "Loading slide")} /> : (
        <article className="kulo-pptx-slide kulo-office-card mx-auto my-4 flex flex-col gap-4 rounded-xl border border-border bg-surface">
          {(slide.title || slide.subtitle) && (
            <header className="flex flex-col gap-1 border-b border-separator pb-3">
              {slide.title && <h3 className="m-0 break-words text-lg font-semibold text-foreground">{slide.title}</h3>}
              {slide.subtitle && <p className="m-0 whitespace-pre-wrap break-words text-sm text-muted">{slide.subtitle}</p>}
            </header>
          )}
          {!slide.title && !slide.subtitle && !slide.blocks.length ? (
            <p className="m-0 px-4 py-6 text-center text-sm text-muted">{tr("此页主要包含版式图形，可在默认应用查看完整效果。", "This slide contains visual layout graphics. Open in default app for full view.")}</p>
          ) : slide.blocks.map((block, i) => (
            block.kind === "text" ? (
              <div key={i} className="flex flex-col gap-2">
                {block.lines.map((l, j) => (
                  <p key={j} className="kulo-pptx-line m-0 flex items-start gap-2 whitespace-pre-wrap break-words text-sm text-foreground" data-level={l.level} style={l.level ? { paddingInlineStart: l.level * 16 } : undefined}>
                    {l.bullet && <span className="shrink-0 select-none text-muted" aria-hidden="true">•</span>}
                    <span>{l.text}</span>
                  </p>
                ))}
              </div>
            ) : block.kind === "table" ? (
              <OfficeTable key={i} rows={block.rows} isHeader={(_, rIdx) => rIdx === 0} renderCell={(c) => c.text} />
            ) : block.kind === "chart" ? (
              <div key={i} className="inline-flex items-center gap-2 self-start rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs text-muted">
                <KuloIcon name="chart" size={16} />
                <span>{block.title ? tr(`图表：${block.title}`, `Chart: ${block.title}`) : tr("图表（可在默认应用查看完整样式）", "Chart (open in default app for full view)")}</span>
              </div>
            ) : <OfficeImage key={i} image={block.image} alt={block.alt} onOpen={openLightbox} />
          ))}
          {slide.omittedImages > 0 && <OfficeNotice>{tr("部分图片超出预览体积预算已省略。", "Some images were omitted to stay within preview limits.")}</OfficeNotice>}
          {slide.notes && (
            <div className="border-t border-separator pt-3">
              <Disclosure>
                <Disclosure.Heading><Button slot="trigger" variant="ghost" size="sm"><span>{tr("演讲备注", "Speaker notes")}</span><Disclosure.Indicator /></Button></Disclosure.Heading>
                <Disclosure.Content><Disclosure.Body className="whitespace-pre-wrap break-words pt-2 text-sm text-muted">{slide.notes}</Disclosure.Body></Disclosure.Content>
              </Disclosure>
            </div>
          )}
        </article>
      )}
    </div>
  );
}
