import { Button, Card, Link, Modal } from "@heroui/react";
import type { ChatAttachment } from "@kulo/protocol";
import { createPortal } from "react-dom";
import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState,
  type ComponentType, type KeyboardEvent, type PointerEvent,
} from "react";
import { AppModal } from "../../components/ui-primitives";
import { resolveAssetUrl } from "../../kulo-api";
import { useResolvedAppearanceMode } from "../../kulo-appearance";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { useImageRefresh } from "../../lib/use-image-refresh";
import { CodeBlock } from "./code-block";
import { filePreviewKind, isOversizedOfficeFile, movePreview, readFileAsset, readTextPreview, type FilePreviewKind } from "./file-actions";
import type { PreviewFile } from "./markdown-document";
import { FileActions, FileHeader, FileName, formatAssetSize } from "./file-header";
import { PreviewTable, delimitedSheet } from "./table-preview";
import { HtmlPreview, SvgPreview, useFileReading } from "./file-reading";
import "./file-preview.css";
import { ModalFooterComposer, usePreviewCommandContext, type ModalFooterComposerTarget } from "./modal-footer-composer";
import { PreviewFeedback, useElementSize } from "./office-preview-shell";
import "./chat-content.css";
import "./chat-ui.css";

export { isPreviewableFile } from "./file-actions";
export interface PreviewSize { width: number; height: number }
export interface ImagePreviewSource { asset?: ChatAttachment; src: string; name: string; size?: number; width?: number; height?: number }
export interface PreviewableImage extends ImagePreviewSource { gallery?: ImagePreviewSource[]; index?: number }
type Pan = { x: number; y: number };
type LoadState = { forSrc: string | undefined; useOriginal: boolean; failed: boolean; attempt: number };
const PAD = 24;
const MAX_SCALE = 8;
const DIRS: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
const inner = (v: number) => Math.max(1, v - PAD * 2);
const clamp = (v: number, lim: number) => (lim > 0 ? Math.max(-lim, Math.min(lim, v)) : 0);

export const fitPreviewScale = (img: PreviewSize, vp: PreviewSize) =>
  img.width <= 0 || img.height <= 0 || vp.width <= 0 || vp.height <= 0 ? 1 : Math.min(1, inner(vp.width) / img.width, inner(vp.height) / img.height);
export const constrainPreviewScale = (scale: number, fit: number) => Math.min(MAX_SCALE, Math.max(Math.min(fit, 0.1), scale));
export const previewPanLimits = (img: PreviewSize, vp: PreviewSize, scale: number): Pan =>
  ({ x: Math.max(0, (img.width * scale - inner(vp.width)) / 2), y: Math.max(0, (img.height * scale - inner(vp.height)) / 2) });
export function constrainPreviewPan(pan: Pan, img: PreviewSize, vp: PreviewSize, scale: number): Pan {
  const lim = previewPanLimits(img, vp, scale);
  return { x: clamp(pan.x, lim.x), y: clamp(pan.y, lim.y) };
}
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
export const safeContentUrl = (v: string, allowBlob = false) =>
  !v || /[\u0000-\u0020\\]/.test(v) ? undefined
    : (v.startsWith("/") && !v.startsWith("//")) || /^https?:\/\//i.test(v) || (allowBlob && /^blob:https?:\/\//i.test(v)) ? v : undefined;
export const resolveImageThumbUrl = (url: string) => (/^\/api\/uploads\/[^/?#]+$/.test(url) ? `${url}?variant=thumb` : url);

function usePaperTheme() {
  const appTheme = useResolvedAppearanceMode();
  const [state, setState] = useState<{ theme: "light" | "dark"; dark: boolean }>(() => ({ theme: appTheme, dark: appTheme === "dark" }));
  if (state.theme !== appTheme) setState({ theme: appTheme, dark: appTheme === "dark" });
  const dark = state.theme === appTheme ? state.dark : appTheme === "dark";
  return { dark, toggle: () => setState({ theme: appTheme, dark: !dark }) };
}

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
      {!onPreviewImage && <AssetPreview image={preview} onClose={() => setPreview(null)} />}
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
      {!onPreviewImage && <AssetPreview image={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

type View = { failed: boolean; loaded: boolean; attempt: number; dragging: boolean; natural: PreviewSize | null; scale: number | null; pan: Pan };
const EMPTY: View = { failed: false, loaded: false, attempt: 0, dragging: false, natural: null, scale: null, pan: { x: 0, y: 0 } };

export function AssetPreview({ image, onClose }: { image: PreviewableImage | null; onClose: () => void }) {
  const { locale } = useI18n();
  const retained = useRef<PreviewableImage | null>(image);
  if (image) retained.current = image;
  const shown = image ?? retained.current;
  const [index, setIndex] = useState(0);
  const { dark, toggle: togglePaper } = usePaperTheme();
  const [view, setView] = useState<View>(EMPTY);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const vp = useElementSize(stage);
  const refs = useRef<{ out: HTMLButtonElement | null; in: HTMLButtonElement | null; drag: { id: number; x: number; y: number; pan: Pan } | null }>({ out: null, in: null, drag: null });
  useLayoutEffect(() => void (image && setIndex(image.index ?? 0)), [image]);

  const gallery = shown?.gallery?.length ? shown.gallery : shown ? [shown] : [];
  const current = gallery[index] ?? shown;
  const src = current ? safeContentUrl(current.src, true) : undefined;
  const refresh = useImageRefresh(image ? src : undefined);
  const fit = view.natural ? fitPreviewScale(view.natural, vp) : 1;
  const scale = view.scale ?? fit;
  const lim = view.natural ? previewPanLimits(view.natural, vp, scale) : { x: 0, y: 0 };
  const ready = view.loaded && view.natural !== null && vp.width > 0 && vp.height > 0;
  const canPan = ready && (lim.x > 0 || lim.y > 0);
  const finishDrag = useCallback(() => {
    const id = refs.current.drag?.id;
    refs.current.drag = null;
    setView((v) => (v.dragging ? { ...v, dragging: false } : v));
    if (id !== undefined && stage?.hasPointerCapture(id)) stage.releasePointerCapture(id);
  }, [stage]);

  useLayoutEffect(() => {
    setView(EMPTY);
    finishDrag();
  }, [src, finishDrag]);
  useLayoutEffect(() => {
    if (!view.natural) return;
    const nat = view.natural;
    setView((v) => ({ ...v, pan: constrainPreviewPan(v.pan, nat, vp, scale) }));
  }, [view.natural, vp, scale]);

  const move = (step: number) => setIndex((v) => (v + step + gallery.length) % gallery.length);
  const setZoom = (next: number | null) => {
    const ns = next === null ? null : constrainPreviewScale(next, fit);
    const vis = ns ?? fit;
    const active = document.activeElement;
    if (active && ((active === refs.current.out && vis <= Math.min(fit, 0.1)) || (active === refs.current.in && vis >= MAX_SCALE))) {
      stage?.focus({ preventScroll: true });
    }
    finishDrag();
    setView((v) => ({ ...v, scale: ns, pan: { x: 0, y: 0 } }));
  };
  const beginPan = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canPan) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    refs.current.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: view.pan };
    setView((v) => ({ ...v, dragging: true }));
  };
  const updatePan = (e: PointerEvent<HTMLDivElement>) => {
    const d = refs.current.drag;
    if (!d || d.id !== e.pointerId || !view.natural) return;
    const pan = constrainPreviewPan({ x: d.pan.x + e.clientX - d.x, y: d.pan.y + e.clientY - d.y }, view.natural, vp, scale);
    setView((v) => ({ ...v, pan }));
  };
  const onStageKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!ready) return;
    if (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "0") {
      e.preventDefault();
      setZoom(e.key === "0" ? null : e.key === "-" ? scale / 1.25 : scale * 1.25);
    } else if (canPan && view.natural && DIRS[e.key]) {
      e.preventDefault();
      const [dx, dy] = DIRS[e.key]!;
      const step = e.shiftKey ? 120 : 48;
      const nat = view.natural;
      setView((v) => ({ ...v, pan: constrainPreviewPan({ x: v.pan.x + dx * step, y: v.pan.y + dy * step }, nat, vp, scale) }));
    }
  };
  const onNavKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!e.defaultPrevented && gallery.length > 1 && !(e.target instanceof HTMLInputElement) && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      move(e.key === "ArrowLeft" ? -1 : 1);
    }
  };
  const meta = [current?.width && current.height ? `${current.width} × ${current.height}` : "", formatAssetSize(current?.size), gallery.length > 1 ? `${index + 1} / ${gallery.length}` : ""].filter(Boolean).join(" · ");
  const scaleText = ready ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: scale < 0.01 ? 2 : 0 }).format(scale * 100)}%` : "—";

  return (
    <Modal.Backdrop isOpen={image !== null} onOpenChange={(open) => void (!open && onClose())}>
      <Modal.Container size="cover" placement="center" className="kulo-chat-preview-container">
        <div className="kulo-chat-preview-events" onKeyDown={onNavKey}>
          <Modal.Dialog className="kulo-chat-preview-dialog" aria-label={tr("图片预览", "Image preview")}>
            <Modal.CloseTrigger aria-label={tr("关闭图片预览", "Close image preview")} />
            <Modal.Header className="kulo-chat-preview-header">
              <Modal.Heading className="kulo-chat-truncate">{current?.name ?? tr("图片", "Image")}</Modal.Heading>
              <span className="kulo-chat-meta">{meta}</span>
            </Modal.Header>
            <Modal.Body className="kulo-chat-preview-body">
              <div
                ref={setStage} className="kulo-chat-preview-stage kulo-image-paper" data-paper={dark ? "dark" : "light"} data-pannable={canPan || undefined} data-dragging={view.dragging || undefined}
                tabIndex={0} role="region" aria-label={tr("图片画布", "Image canvas")} aria-keyshortcuts="+ - 0 ArrowLeft ArrowRight ArrowUp ArrowDown"
                onKeyDown={onStageKey} onPointerDown={beginPan} onPointerMove={updatePan}
                onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
              >
                {src && !view.failed ? (
                  <>
                    <img
                      key={`${src}:${view.attempt}`} className="kulo-chat-preview-image" src={src} alt={current?.name ?? tr("图片", "Image")} draggable={false} data-ready={ready || undefined}
                      style={{ width: view.natural?.width, height: view.natural?.height, transform: `translate(calc(-50% + ${view.pan.x}px), calc(-50% + ${view.pan.y}px)) scale(${scale})` }}
                      onLoad={(e) => {
                        const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                        setView((v) => ({ ...v, natural: { width, height }, loaded: true }));
                      }}
                      onError={() => setView((v) => ({ ...v, failed: true, loaded: false }))}
                    />
                    {!ready && <span role="status">{tr("加载中…", "Loading…")}</span>}
                  </>
                ) : <span role="status">{tr("图片无法显示", "Image unavailable")}</span>}
              </div>
            </Modal.Body>
            <Modal.Footer className="kulo-chat-preview-footer">
              {gallery.length > 1 && (
                <div className="kulo-chat-actions">
                  <Button size="sm" variant="secondary" aria-label={tr("上一张图片", "Previous image")} onPress={() => move(-1)}><KuloIcon name="arrow-left" size={16} /></Button>
                  <Button size="sm" variant="secondary" aria-label={tr("下一张图片", "Next image")} onPress={() => move(1)}><KuloIcon name="chevron-right" size={16} /></Button>
                </div>
              )}
              <div className="kulo-chat-preview-tools" role="group" aria-label={tr("图片缩放", "Image zoom")}>
                {src && view.failed && (
                  <Button size="sm" variant="secondary" onPress={() => refresh(() => setView((v) => ({ ...v, failed: false, attempt: v.attempt + 1 })))}>
                    {tr("重试", "Retry")}
                  </Button>
                )}
                <Button ref={(el) => void (refs.current.out = el)} size="sm" variant="ghost" isIconOnly aria-label={tr("缩小图片", "Zoom out")} isDisabled={!ready || scale <= Math.min(fit, 0.1)} onPress={() => setZoom(scale / 1.25)}>
                  <span aria-hidden="true">−</span>
                </Button>
                <output className="kulo-chat-preview-scale" aria-label={tr("图片缩放比例", "Image zoom level")}>{scaleText}</output>
                <Button ref={(el) => void (refs.current.in = el)} size="sm" variant="ghost" isIconOnly aria-label={tr("放大图片", "Zoom in")} isDisabled={!ready || scale >= MAX_SCALE} onPress={() => setZoom(scale * 1.25)}>
                  <KuloIcon name="add" size={18} />
                </Button>
                <Button size="sm" variant="secondary" isDisabled={!ready} aria-pressed={view.scale === null} onPress={() => setZoom(null)}>{tr("适应窗口", "Fit to window")}</Button>
                <Button size="sm" variant="ghost" isDisabled={!ready} aria-pressed={view.scale === 1} onPress={() => setZoom(1)}>100%</Button>
                {current?.asset ? <FileActions asset={current.asset} dark={dark} onPaperChange={togglePaper} />
                  : src && <Link href={src} download={current?.name} target="_blank" rel="noopener noreferrer" className="kulo-chat-download-link">{tr("另存为", "Save as")}</Link>}
              </div>
            </Modal.Footer>
          </Modal.Dialog>
        </div>
      </Modal.Container>
    </Modal.Backdrop>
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
