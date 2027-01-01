import { Button, Card } from "@heroui/react";
import type { ChatAttachment } from "@kulo/protocol";
import { createPortal } from "react-dom";
import {
  lazy, Suspense, useEffect, useLayoutEffect, useRef, useState,
  type ComponentType,
} from "react";
import { AppModal } from "../../components/ui-primitives";
import { resolveAssetUrl } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { useImageRefresh } from "../../lib/use-image-refresh";
import { CodeBlock } from "./code-block";
import { filePreviewKind, isOversizedOfficeFile, movePreview, readFileAsset, readTextPreview, type FilePreviewKind } from "./file-actions";
import type { PreviewFile } from "./markdown-document";
import { FileActions, FileHeader, FileName } from "./file-header";
import { PreviewTable, delimitedSheet } from "./table-preview";
import { HtmlPreview, SvgPreview, useFileReading } from "./file-reading";
import "./file-preview.css";
import {
  constrainPreviewPan, constrainPreviewScale, fitPreviewScale, ImageLightbox, previewPanLimits,
  safeContentUrl, usePaperTheme, zoomPreviewAtPoint,
  type ImagePreviewSource, type PreviewableImage, type PreviewSize,
} from "./image-lightbox";
import { ModalFooterComposer, usePreviewCommandContext, type ModalFooterComposerTarget } from "./modal-footer-composer";
import { PreviewFeedback } from "./office-preview-shell";
import "./chat-content.css";
import "./chat-ui.css";

export { isPreviewableFile } from "./file-actions";
export {
  constrainPreviewPan, constrainPreviewScale, fitPreviewScale, ImageLightbox as AssetPreview,
  previewPanLimits, safeContentUrl, zoomPreviewAtPoint,
  type ImagePreviewSource, type PreviewableImage, type PreviewSize,
};
type LoadState = { forSrc: string | undefined; useOriginal: boolean; failed: boolean; attempt: number };
export const initialAssetImageLoadState = (forSrc: string | undefined): LoadState => ({ forSrc, useOriginal: false, failed: false, attempt: 0 });
const normLoad = (s: LoadState, src: string | undefined) => (s.forSrc === src ? s : initialAssetImageLoadState(src));
export const resolveAssetImageDisplaySrc = (src: string | undefined, thumb: string | undefined, s: LoadState) =>
  !src ? undefined : normLoad(s, src).useOriginal ? src : (thumb ?? src);
export function transitionAssetImageError(s: LoadState, src: string | undefined, thumb: string | undefined) {
  const eff = normLoad(s, src);
  const fellBackToOriginal = !eff.useOriginal && Boolean(src && thumb && thumb !== src);
  return { next: { forSrc: src, useOriginal: fellBackToOriginal || eff.useOriginal, failed: !fellBackToOriginal, attempt: eff.attempt }, fellBackToOriginal };
}
export const transitionAssetImageRetry = (s: LoadState, src: string | undefined): LoadState =>
  ({ forSrc: src, useOriginal: false, failed: false, attempt: normLoad(s, src).attempt + 1 });
export { formatAssetSize } from "./file-header";
export const resolveImageThumbUrl = (url: string) => (/^\/api\/uploads\/[^/?#]+$/.test(url) ? `${url}?variant=thumb` : url);

export function AssetImage({ image, onPreviewImage, count }: { image: PreviewableImage; onPreviewImage?: (i: PreviewableImage) => void; count?: number }) {
  useI18n();
  const src = safeContentUrl(image.src, true);
  const thumb = src ? resolveImageThumbUrl(src) : undefined;
  const [load, setLoad] = useState(() => initialAssetImageLoadState(src));
  const [preview, setPreview] = useState<PreviewableImage | null>(null);
  const refresh = useImageRefresh(src);
  useLayoutEffect(() => setLoad((c) => normLoad(c, src)), [src]);
  const eff = normLoad(load, src);
  const displaySrc = resolveAssetImageDisplaySrc(src, thumb, eff);
  const retry = () => refresh(() => setLoad((c) => transitionAssetImageRetry(c, src)));
  return (
    <span className="kulo-chat-image" data-asset-id={image.asset?.id}>
      {displaySrc && !eff.failed ? (
        <Button aria-label={tr(`预览图片：${image.name}`, `Preview image: ${image.name}`)} className="kulo-chat-image-trigger" variant="ghost" onPress={() => (onPreviewImage ? onPreviewImage(image) : setPreview(image))}>
          <img
            key={`${displaySrc}:${eff.attempt}`} src={displaySrc} alt={image.name} width={image.width} height={image.height} loading="lazy" decoding="async"
            onError={() => {
              const out = transitionAssetImageError(eff, src, thumb);
              if (out.fellBackToOriginal && eff.attempt === 0) refresh(() => setLoad(out.next));
              else setLoad(out.next);
            }}
          />
          {count !== undefined && count > 0 && <span className="kulo-chat-image-count">+{count}</span>}
        </Button>
      ) : (
        <span className="kulo-chat-image-error" role="status">
          <KuloIcon name="image" size={24} />
          <span>{tr("图片无法显示", "Image unavailable")}</span>
          {src && <Button size="sm" variant="secondary" onPress={retry}>{tr("重试", "Retry")}</Button>}
        </span>
      )}
      {!onPreviewImage && <ImageLightbox image={preview} onClose={() => setPreview(null)} />}
    </span>
  );
}

export function AssetImageGallery({ assets, onPreviewImage }: { assets: ChatAttachment[]; compact?: boolean; onPreviewImage?: (i: PreviewableImage) => void }) {
  useI18n();
  const [selected, setSelected] = useState<PreviewableImage | null>(null);
  const images: ImagePreviewSource[] = assets.map((a) => ({ asset: a, src: resolveAssetUrl(a.url), name: a.name, size: a.size, width: a.width, height: a.height }));
  if (!images.length) return null;
  return (
    <div className="kulo-chat-image-gallery" data-count={Math.min(images.length, 4)}>
      {images.slice(0, 4).map((image, i) => (
        <AssetImage key={assets[i]!.id} image={{ ...image, gallery: images, index: i }} onPreviewImage={onPreviewImage ?? setSelected} count={i === 3 ? images.length - 4 : undefined} />
      ))}
      {!onPreviewImage && <ImageLightbox image={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

const LAZY_PREVIEWS: Partial<Record<FilePreviewKind, ComponentType<{ asset: ChatAttachment; onPreviewImage?: (i: PreviewableImage) => void }>>> = {
  pdf: lazy(() => import("./pdf-preview")),
  xlsx: lazy(() => import("./xlsx-preview")),
  pptx: lazy(() => import("./pptx-preview")),
  docx: lazy(() => import("./docx-preview")),
};

type MarkdownOptions = Omit<React.ComponentProps<typeof KuloMarkdown>, "text" | "documentBlocks">;

function useTextPreview(asset: PreviewFile, kind: FilePreviewKind | undefined, near: boolean) {
  return useAbortableResource(
    async (sig) => {
      const result = asset.id === undefined
        ? { text: asset.text, truncated: false }
        : await readTextPreview(await readFileAsset(asset.id, sig), sig);
      const separator = /\.tsv$/i.test(asset.name) || asset.mimeType.startsWith("text/tab-separated-values") ? "\t" : ",";
      return { ...result, sheet: kind === "csv" ? delimitedSheet(result.text, separator, asset.name) : undefined };
    },
    [asset.id, kind, asset.id === undefined ? asset.text : undefined],
    { enabled: near && (kind === "markdown" || kind === "text" || kind === "csv"),
      keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") },
  );
}

function TextPreview({ resource, markdown }: { resource: ReturnType<typeof useTextPreview>; markdown?: MarkdownOptions }) {
  const { data, error, reload } = resource;
  if (error) return <PreviewFeedback error={error} onRetry={() => void reload()} />;
  if (!data) return <PreviewFeedback />;
  if (data.sheet) return <PreviewTable sheet={data.sheet} truncated={data.truncated} />;
  return (
    <div className="kulo-artifact-text bg-surface p-4">
      {markdown && data.text ? <KuloMarkdown {...markdown} text={data.text} /> : <pre className="m-0 whitespace-pre-wrap wrap-anywhere text-sm">{data.text || tr("空文件", "Empty file")}</pre>}
      {data.truncated && <p className="kulo-item-description">{tr("仅预览前 256 KB，可打开原文件查看全文。", "Showing the first 256 KB. Open the original to read more.")}</p>}
    </div>
  );
}

export function FileMessage({
  asset, markdownOptions, defaultExpanded = true, compact = false, onPreviewImage,
  topicId, conversationId, connected, getUnavailableReason, onSendToTopic,
}: {
  asset: PreviewFile; markdownOptions?: MarkdownOptions; defaultExpanded?: boolean; compact?: boolean;
  onPreviewImage?: (image: PreviewableImage) => void;
  topicId?: string; conversationId?: number; connected?: boolean;
  getUnavailableReason?: (target: ModalFooterComposerTarget) => string | undefined;
  onSendToTopic?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
}) {
  useI18n();
  const ctx = usePreviewCommandContext();
  const effTopicId = topicId ?? ctx?.topicId;
  const effConvId = conversationId ?? ctx?.conversationId;
  const effConnected = connected ?? ctx?.connected ?? true;
  const effGetUnavailable = getUnavailableReason ?? ctx?.getUnavailableReason;
  const effOnSend = onSendToTopic ?? ctx?.onSendToTopic;
  const kind = filePreviewKind(asset);
  const previewable = kind !== undefined && !isOversizedOfficeFile(asset);
  const html = kind === "html" && asset.id !== undefined;
  const [ui, setUi] = useState(() => ({ expanded: defaultExpanded, large: false, composing: false, source: false, near: false, target: null as ModalFooterComposerTarget | null }));
  const [inlineStage, setInlineStage] = useState<HTMLDivElement | null>(null);
  const [largeStage, setLargeStage] = useState<HTMLDivElement | null>(null);
  const [mount] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const { dark, toggle: togglePaper } = usePaperTheme();
  const [zoom, setZoom] = useState(1);
  const textPreview = useTextPreview(asset, kind, ui.near);
  const [raw, setRaw] = useState(asset.id === undefined && asset.sourceFirst);
  const markdown = kind === "markdown" ? {
    source: raw, toggle: () => setRaw(v => !v), text: textPreview.data?.text, truncated: textPreview.data?.truncated,
  } : undefined;
  const controls = { dark, onPaperChange: togglePaper, zoom, onZoom: kind === "pdf" ? undefined : setZoom, markdown };
  const reading = useFileReading(mount, kind, !ui.large && ui.expanded && ui.near);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const sourceTrigger = useRef<HTMLButtonElement>(null);
  const isCompact = !previewable || (compact && !ui.expanded);
  const sourceRes = useAbortableResource(
    async (sig) => asset.id === undefined ? asset.text : (await readFileAsset(asset.id, sig)).text(),
    [asset.id],
    { enabled: ui.source, fallbackError: tr("源码读取失败", "Unable to read source") },
  );
  useEffect(() => {
    if (defaultExpanded) setUi(u => u.expanded ? u : { ...u, expanded: true });
  }, [defaultExpanded]);
  useEffect(() => {
    if (!previewable || ui.near || !ui.expanded || !root.current) return;
    if (typeof IntersectionObserver === "undefined") return setUi((u) => ({ ...u, near: true }));
    const obs = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      setUi((u) => ({ ...u, near: true }));
      obs.disconnect();
    }, { rootMargin: "400px" });
    obs.observe(root.current);
    return () => obs.disconnect();
  }, [previewable, ui.near, ui.expanded]);
  // The parent may locate a file as soon as a new message window mounts.
  useLayoutEffect(() => {
    const reveal = (e: Event) => {
      const target = (e as CustomEvent<{ assetId?: string; messageId?: number }>).detail;
      if (asset.id === undefined || target?.assetId !== asset.id) return;
      const row = root.current?.closest<HTMLElement>("[data-message-id]");
      if (target.messageId !== undefined && row?.dataset.messageId !== String(target.messageId)) return;
      setUi((u) => ({ ...u, expanded: true, near: true }));
    };
    window.addEventListener("kulo:reveal-file", reveal);
    return () => window.removeEventListener("kulo:reveal-file", reveal);
  }, [asset.id]);
  useLayoutEffect(() => {
    if (mount) {
      mount.className = "kulo-artifact-live-preview scrollbar";
      mount.dataset.kind = kind;
      mount.dataset.reading = reading.expanded ? "expanded" : "preview";
      mount.dataset.paper = dark ? "dark" : "light";
      mount.toggleAttribute("data-foldable", reading.overflow);
      mount.style.setProperty("--kulo-file-zoom", String(zoom));
    }
    movePreview(mount, ui.large ? largeStage : inlineStage);
  }, [mount, ui.large, inlineStage, largeStage, kind, reading.expanded, reading.overflow, dark, zoom]);

  const openLarge = () => {
    if (inlineStage && ui.expanded) inlineStage.style.minHeight = inlineStage.offsetHeight + "px";
    setUi((u) => ({
      ...u, near: true, large: true, composing: false,
      target: asset.id !== undefined && effTopicId && effOnSend ? { targetKind: "file", topicId: effTopicId, ...(effConvId !== undefined ? { conversationId: effConvId } : {}), fileLabel: asset.name } : null,
    }));
  };
  const closeLarge = () => {
    movePreview(mount, inlineStage);
    if (inlineStage) inlineStage.style.removeProperty("min-height");
    setUi((u) => ({ ...u, large: false, composing: false, target: null }));
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const LazyPreview = kind ? LAZY_PREVIEWS[kind] : undefined;
  const readLabel = reading.expanded ? tr("收起", "Collapse") : tr("展开", "Expand");

  return (
    <>
      <Card ref={root} variant="secondary" className="kulo-chat-artifact" data-asset-id={asset.id} data-kind={kind ?? "file"} data-compact={isCompact || undefined}>
        <FileHeader asset={asset} onPreview={previewable ? openLarge : undefined} triggerRef={trigger} compact={isCompact}
          {...(previewable && ui.expanded ? controls : {})} />
        {previewable && <div className="kulo-artifact-inline-stage" ref={setInlineStage} hidden={!ui.expanded} />}
        {previewable && ui.expanded && reading.overflow && (
          <div className="kulo-artifact-collapsed">
            <Button variant="ghost" size="sm" aria-expanded={reading.expanded}
              aria-label={tr(`${readLabel}阅读：${asset.name}`, `${readLabel} reading: ${asset.name}`)} onPress={reading.toggle}>
              {readLabel}<KuloIcon className="kulo-artifact-collapse-icon" name="chevron-down" size={16} />
            </Button>
          </div>
        )}
      </Card>
      {mount && previewable && ui.near && createPortal(
        LazyPreview && asset.id !== undefined ? <Suspense fallback={<PreviewFeedback />}><LazyPreview key={asset.id} asset={asset} onPreviewImage={onPreviewImage} /></Suspense>
          : html ? <HtmlPreview key={asset.id} asset={asset} dark={dark} zoom={zoom} onHeight={reading.setHtmlHeight} />
          : kind === "svg" && asset.id !== undefined ? <SvgPreview key={asset.id} asset={asset} />
          : <TextPreview resource={textPreview} markdown={markdown && !raw ? { onPreviewImage, ...markdownOptions } : undefined} />,
        mount,
      )}
      {(ui.large || largeStage) && <AppModal
        open={ui.large} title={<FileName name={asset.name} />} ariaLabel={asset.name} size="cover"
        closeLabel={tr("关闭文件预览", "Close file preview")} onClose={closeLarge} returnFocusTo={trigger}
        dismissable={!ui.composing} dialogClassName="kulo-file-dialog flex h-full min-h-0 flex-col" bodyClassName="flex min-h-0 flex-1"
        footerClassName="flex flex-wrap items-end justify-between gap-2"
        footer={(
          <>
            {ui.target && effOnSend && <ModalFooterComposer target={ui.target} connected={effConnected} unavailableReason={effGetUnavailable?.(ui.target)} onExpandChange={(c) => setUi((u) => ({ ...u, composing: c }))} onSendToTopic={effOnSend} />}
            {html && <Button ref={sourceTrigger} size="sm" variant="ghost" onPress={() => setUi(u => ({ ...u, source: true }))}>{tr("查看源码", "View source")}</Button>}
            <FileActions asset={asset} {...controls} />
          </>
        )}
      >
        <div className="kulo-artifact-large-stage" ref={setLargeStage} />
      </AppModal>}
      {html && ui.large && <AppModal
        open={ui.source} title={<FileName name={asset.name} />} ariaLabel={asset.name} size="lg" closeLabel={tr("关闭源码", "Close source")}
        onClose={() => setUi((u) => ({ ...u, source: false }))} returnFocusTo={sourceTrigger}
      >
        {sourceRes.error ? <PreviewFeedback error={sourceRes.error} onRetry={() => void sourceRes.reload()} />
          : sourceRes.data === null ? <PreviewFeedback loadingText={tr("正在读取源码", "Loading source")} />
          : <CodeBlock code={sourceRes.data} language="html" fileName={asset.name} />}
      </AppModal>}
    </>
  );
}
