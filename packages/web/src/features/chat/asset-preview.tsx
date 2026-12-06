import { Button, Card, Dropdown, Label, Link, Modal } from "@heroui/react";
import { isHtmlArtifact, type ChatAttachment } from "@kulo/protocol";
import { createPortal } from "react-dom";
import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState,
  type ComponentType, type KeyboardEvent, type PointerEvent, type ReactNode,
} from "react";
import { ensureMediaSession, resolveAssetUrl } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { CodeBlock } from "./code-block";
import {
  desktopFileBridge, downloadFileAsset, filePreviewKind, isOversizedOfficeFile, movePreview,
  openFileInDefaultApp, openHtmlInBrowser, prepareHtmlPreview, readFileAsset, readTextPreview, type FilePreviewKind,
} from "./file-actions";
import { ModalFooterComposer, usePreviewCommandContext, type ModalFooterComposerTarget } from "./modal-footer-composer";
import { PreviewFeedback, useElementSize } from "./office-preview-shell";
import "./chat-content.css";
import "./chat-ui.css";

export { isPreviewableFile } from "./file-actions";
export interface PreviewSize { width: number; height: number }
export interface ImagePreviewSource { src: string; name: string; size?: number; width?: number; height?: number }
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
export const formatAssetSize = (b?: number) =>
  b === undefined || !Number.isFinite(b) || b < 0 ? "" : b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
export const safeContentUrl = (v: string, allowBlob = false) =>
  !v || /[\u0000-\u0020\\]/.test(v) ? undefined
    : (v.startsWith("/") && !v.startsWith("//")) || /^https?:\/\//i.test(v) || (allowBlob && /^blob:https?:\/\//i.test(v)) ? v : undefined;
export const resolveImageThumbUrl = (url: string) => (/^\/api\/uploads\/[^/?#]+$/.test(url) ? `${url}?variant=thumb` : url);

const refreshUpload = (src: string | undefined, onDone?: () => void) =>
  src?.startsWith("/api/uploads/") ? void ensureMediaSession(true).catch(() => undefined).finally(onDone) : onDone?.();

export function AssetImage({ image, onPreviewImage, count }: { image: PreviewableImage; onPreviewImage?: (i: PreviewableImage) => void; count?: number }) {
  useI18n();
  const src = safeContentUrl(image.src, true);
  const thumb = src ? resolveImageThumbUrl(src) : undefined;
  const [load, setLoad] = useState(() => initialAssetImageLoadState(src));
  const [preview, setPreview] = useState<PreviewableImage | null>(null);
  const activeSrc = useRef(src);
  activeSrc.current = src;
  useLayoutEffect(() => setLoad((c) => normLoad(c, src)), [src]);
  const eff = normLoad(load, src);
  const displaySrc = resolveAssetImageDisplaySrc(src, thumb, eff);
  const retry = () => refreshUpload(src, () => void (activeSrc.current === src && setLoad((c) => transitionAssetImageRetry(c, src))));
  return (
    <span className="kulo-chat-image">
      {displaySrc && !eff.failed ? (
        <Button aria-label={tr(`预览图片：${image.name}`, `Preview image: ${image.name}`)} className="kulo-chat-image-trigger" variant="ghost" onPress={() => (onPreviewImage ? onPreviewImage(image) : setPreview(image))}>
          <img
            key={`${displaySrc}:${eff.attempt}`} src={displaySrc} alt={image.name} width={image.width} height={image.height} loading="lazy" decoding="async"
            onError={() => {
              const out = transitionAssetImageError(eff, src, thumb);
              setLoad(out.next);
              if (!out.fellBackToOriginal) refreshUpload(src);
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

export function AssetImageGallery({ assets, onPreviewImage }: { assets: ChatAttachment[]; onPreviewImage?: (i: PreviewableImage) => void }) {
  useI18n();
  const [selected, setSelected] = useState<PreviewableImage | null>(null);
  const images: ImagePreviewSource[] = assets.map((a) => ({ src: resolveAssetUrl(a.url), name: a.name, size: a.size, width: a.width, height: a.height }));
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
  const [view, setView] = useState<View>(EMPTY);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const vp = useElementSize(stage);
  const refs = useRef<{ out: HTMLButtonElement | null; in: HTMLButtonElement | null; drag: { id: number; x: number; y: number; pan: Pan } | null }>({ out: null, in: null, drag: null });
  useLayoutEffect(() => void (image && setIndex(image.index ?? 0)), [image]);

  const gallery = shown?.gallery?.length ? shown.gallery : shown ? [shown] : [];
  const current = gallery[index] ?? shown;
  const src = current ? safeContentUrl(current.src, true) : undefined;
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
    if ((document.activeElement === refs.current.out && vis <= Math.min(fit, 0.1)) || (document.activeElement === refs.current.in && vis >= MAX_SCALE)) {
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
    const nat = view.natural;
    setView((v) => ({ ...v, pan: constrainPreviewPan({ x: d.pan.x + e.clientX - d.x, y: d.pan.y + e.clientY - d.y }, nat, vp, scale) }));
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
                ref={setStage} className="kulo-chat-preview-stage" data-pannable={canPan || undefined} data-dragging={view.dragging || undefined}
                tabIndex={0} role="region" aria-label={tr("图片画布", "Image canvas")} aria-keyshortcuts="+ - 0 ArrowLeft ArrowRight ArrowUp ArrowDown"
                onKeyDown={onStageKey} onPointerDown={beginPan} onPointerMove={updatePan}
                onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
              >
                {src && !view.failed ? (
                  <>
                    <img
                      key={`${src}:${view.attempt}`} className="kulo-chat-preview-image" src={src} alt={current?.name ?? tr("图片", "Image")} draggable={false} data-ready={ready || undefined}
                      style={{ width: view.natural?.width, height: view.natural?.height, transform: `translate(calc(-50% + ${view.pan.x}px), calc(-50% + ${view.pan.y}px)) scale(${scale})` }}
                      onLoad={(e) => setView((v) => ({ ...v, natural: { width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight }, loaded: true }))}
                      onError={() => {
                        setView((v) => ({ ...v, failed: true, loaded: false }));
                        refreshUpload(src);
                      }}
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
                  <Button size="sm" variant="secondary" onPress={() => refreshUpload(src, () => setView((v) => ({ ...v, failed: false, attempt: v.attempt + 1 })))}>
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
                {src && <Link href={src} download={current?.name} target="_blank" rel="noopener noreferrer" className="kulo-chat-download-link">{tr("下载", "Download")}</Link>}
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

function TextPreview({ asset, markdown }: { asset: ChatAttachment; markdown: boolean }) {
  const { data, error, reload } = useAbortableResource(
    async (sig) => readTextPreview(await readFileAsset(asset.id, sig), sig),
    [asset.id],
    { keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") },
  );
  if (error) return <PreviewFeedback error={error} onRetry={() => void reload()} />;
  if (!data) return <PreviewFeedback />;
  return (
    <div className="kulo-artifact-text bg-surface p-4">
      {markdown ? <KuloMarkdown text={data.text} /> : <pre className="m-0 whitespace-pre-wrap break-words text-sm">{data.text || tr("空文件", "Empty file")}</pre>}
      {data.truncated && <p className="kulo-item-description">{tr("仅预览前 256 KB，下载或用默认应用查看完整内容。", "Previewing the first 256 KB. Download or open the original for the complete file.")}</p>}
    </div>
  );
}

export function FileMessage({
  asset, defaultExpanded = true, compact = false, onPreviewImage,
  topicId, conversationId, connected, getUnavailableReason, onSendToTopic,
}: {
  asset: ChatAttachment; defaultExpanded?: boolean; compact?: boolean;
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
  const html = isHtmlArtifact(asset);
  const kind = filePreviewKind(asset);
  const oversized = isOversizedOfficeFile(asset);
  const desktop = desktopFileBridge();
  const previewable = kind !== undefined && !oversized;
  const [ui, setUi] = useState(() => ({ expanded: defaultExpanded, large: false, composing: false, source: false, reading: false, near: false, target: null as ModalFooterComposerTarget | null }));
  const [iframe, setIframe] = useState({ key: 0, loaded: false });
  const [action, setAction] = useState<{ pending?: "open" | "browser" | "download"; error: string }>({ error: "" });
  const [inlineStage, setInlineStage] = useState<HTMLDivElement | null>(null);
  const [largeStage, setLargeStage] = useState<HTMLDivElement | null>(null);
  const [mount] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const refs = useRef<{ action?: AbortController; expand: HTMLButtonElement | null; compact: HTMLButtonElement | null; source: HTMLButtonElement | null; root: HTMLDivElement | null; opened: boolean; touched: boolean }>({ expand: null, compact: null, source: null, root: null, opened: false, touched: false });
  const isCompact = compact && !ui.expanded;
  if ((ui.expanded || ui.large) && ui.near) refs.current.opened = true;

  const lbl = (zh: string, en: string) => tr(`${zh}：${asset.name}`, `${en}: ${asset.name}`);
  const touch = (patch: Partial<typeof ui> | ((u: typeof ui) => Partial<typeof ui>)) => {
    refs.current.touched = true;
    setUi((u) => ({ ...u, near: true, ...(typeof patch === "function" ? patch(u) : patch) }));
  };
  const htmlRes = useAbortableResource(
    async (sig) => {
      setIframe((s) => ({ ...s, loaded: false }));
      return prepareHtmlPreview(asset.id, sig);
    },
    [asset.id],
    { enabled: html && refs.current.opened, keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") },
  );
  const sourceRes = useAbortableResource(
    async (sig) => (await readFileAsset(asset.id, sig)).text(),
    [asset.id],
    { enabled: ui.source, fallbackError: tr("源码读取失败", "Unable to read source") },
  );

  useEffect(() => () => refs.current.action?.abort(), []);
  useEffect(() => void (defaultExpanded && !refs.current.touched && !refs.current.opened && setUi((u) => ({ ...u, expanded: true }))), [defaultExpanded]);
  useEffect(() => {
    if (!previewable || ui.near || !ui.expanded || !refs.current.root) return;
    if (typeof IntersectionObserver === "undefined") return setUi((u) => ({ ...u, near: true }));
    const obs = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      setUi((u) => ({ ...u, near: true }));
      obs.disconnect();
    }, { rootMargin: "400px" });
    obs.observe(refs.current.root);
    return () => obs.disconnect();
  }, [previewable, ui.near, ui.expanded]);
  useEffect(() => {
    const reveal = (e: Event) => void ((e as CustomEvent<{ assetId?: string }>).detail?.assetId === asset.id && touch({ expanded: true }));
    window.addEventListener("kulo:reveal-file", reveal);
    return () => window.removeEventListener("kulo:reveal-file", reveal);
  }, [asset.id]);
  useLayoutEffect(() => {
    if (mount) {
      mount.className = "kulo-artifact-live-preview scrollbar";
      mount.dataset.kind = kind;
      mount.dataset.reading = ui.reading ? "expanded" : "preview";
    }
    movePreview(mount, ui.large ? largeStage : inlineStage);
  }, [mount, ui.large, inlineStage, largeStage, kind, ui.reading]);

  const openLarge = (expandInline: boolean) => touch({
    ...(expandInline ? { expanded: true } : {}), large: true, composing: false,
    target: effTopicId && effOnSend ? { targetKind: "file", topicId: effTopicId, ...(effConvId !== undefined ? { conversationId: effConvId } : {}), fileLabel: asset.name } : null,
  });
  const closeLarge = () => {
    movePreview(mount, inlineStage);
    setUi((u) => ({ ...u, large: false, composing: false, target: null }));
    requestAnimationFrame(() => (isCompact ? refs.current.compact : refs.current.expand)?.focus({ preventScroll: true }));
  };
  const run = async (op: "open" | "browser" | "download") => {
    if (refs.current.action) return;
    const ctrl = new AbortController();
    refs.current.action = ctrl;
    setAction({ pending: op, error: "" });
    try {
      if (op === "download") await downloadFileAsset(asset, ctrl.signal);
      else if (op === "browser" || (!desktop && html)) await openHtmlInBrowser(asset.id, ctrl.signal);
      else await openFileInDefaultApp(asset.id, ctrl.signal);
    } catch (e) {
      if (!ctrl.signal.aborted) setAction({ error: e instanceof Error ? e.message : tr("文件操作失败，请重试", "File action failed. Please retry") });
    } finally {
      if (!ctrl.signal.aborted) {
        setAction((a) => ({ ...a, pending: undefined }));
        refs.current.action = undefined;
      }
    }
  };

  const ext = html ? "HTML" : (asset.name.includes(".") ? asset.name.split(".").at(-1)?.toUpperCase() : undefined);
  const icon = <KuloIcon name={html ? "code" : "document"} size={20} />;
  const thumb = <span className="grid size-10 flex-none place-items-center rounded-[10px] border border-[var(--kulo-card-edge)] bg-surface-tertiary text-muted" aria-hidden="true">{icon}</span>;
  const detail = (
    <span className="flex min-w-20 flex-1 flex-col">
      <span className="kulo-item-title kulo-chat-truncate" title={asset.name}>{asset.name}</span>
      <span className="kulo-item-description">{[ext, formatAssetSize(asset.size)].filter(Boolean).join(" · ")}</span>
    </span>
  );
  const busy = Boolean(action.pending);
  const openBtn = (html || desktop) && (
    <Button size="sm" variant="secondary" isDisabled={busy} isPending={action.pending === "open"} aria-label={desktop ? lbl("在默认应用打开", "Open in default app") : lbl("在浏览器打开", "Open in browser")} onPress={() => void run("open")}>
      {desktop ? tr("默认应用打开", "Open in default app") : tr("浏览器打开", "Open in browser")}
    </Button>
  );
  const dlBtn = (
    <Button size="sm" variant="secondary" isDisabled={busy} isPending={action.pending === "download"} aria-label={lbl("下载文件", "Download file")} onPress={() => void run("download")}>
      {tr("下载", "Download")}
    </Button>
  );
  const errEl = action.error && <p className="kulo-artifact-error m-0 break-words px-4 py-2 text-sm text-danger" role="alert">{action.error}</p>;
  const menuItems = [
    isCompact && desktop && { id: "open", label: tr("默认应用打开", "Open in default app"), disabled: busy },
    { id: "download", label: tr("下载文件", "Download file"), disabled: busy },
    html && { id: "source", label: tr("查看源码", "View source"), disabled: false },
    html && (desktop || isCompact) && { id: "browser", label: tr("在浏览器打开", "Open in browser"), disabled: busy },
    { id: "collapse", label: ui.expanded ? tr("收起预览", "Collapse preview") : tr("展开预览", "Show preview"), disabled: false },
  ].filter((i): i is { id: string; label: string; disabled: boolean } => Boolean(i));
  const menu = previewable && (
    <Dropdown>
      <Button ref={(el) => void (refs.current.source = el)} size="sm" variant="ghost" isIconOnly aria-label={lbl("文件选项", "File options")}><KuloIcon name="more" size={16} /></Button>
      <Dropdown.Popover>
        <Dropdown.Menu aria-label={tr("文件选项", "File options")} onAction={(k) => (k === "source" ? setUi((u) => ({ ...u, source: true })) : k === "collapse" ? touch((u) => ({ expanded: !u.expanded })) : void run(k as "open" | "browser" | "download"))}>
          {menuItems.map((i) => <Dropdown.Item key={i.id} id={i.id} isDisabled={i.disabled} textValue={i.label}><Label>{i.label}</Label></Dropdown.Item>)}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
  const LazyPreview = kind ? LAZY_PREVIEWS[kind] : undefined;
  const modal = (o: { open: boolean; size: "cover" | "lg"; closeLabel: string; onClose: () => void; body: ReactNode; footer?: ReactNode; lockEsc?: boolean; cls?: [string, string] }) => (
    <Modal.Backdrop isOpen={o.open} isKeyboardDismissDisabled={o.lockEsc} onOpenChange={(next) => void (!next && o.onClose())}>
      <Modal.Container size={o.size} scroll="inside">
        <Modal.Dialog className={o.cls?.[0]}>
          <Modal.Header><Modal.Heading>{asset.name}</Modal.Heading><Modal.CloseTrigger aria-label={o.closeLabel} /></Modal.Header>
          <Modal.Body className={o.cls?.[1]}>{o.body}</Modal.Body>
          {o.footer}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );

  return (
    <>
      <Card ref={(el) => void (refs.current.root = el)} variant="secondary" className="kulo-chat-artifact" data-asset-id={asset.id} data-kind={kind ?? "file"} data-compact={isCompact || undefined}>
        {isCompact ? (
          <div className="kulo-artifact-compact-row flex min-w-0 flex-wrap items-center gap-2 p-2">
            {previewable
              ? <Button ref={(el) => void (refs.current.compact = el)} variant="ghost" className="kulo-artifact-compact-trigger flex h-auto min-w-0 flex-1 items-center justify-start gap-3 p-1 text-start" aria-label={lbl("预览文件", "Preview file")} onPress={() => openLarge(false)}>{thumb}{detail}</Button>
              : <div className="flex min-w-[140px] flex-1 items-center gap-3 p-1">{thumb}{detail}</div>}
            <div className="kulo-artifact-actions flex flex-wrap items-center gap-2">{previewable ? menu : <>{openBtn}{dlBtn}</>}</div>
          </div>
        ) : (
          <Card.Header className="kulo-artifact-header flex min-w-0 flex-wrap items-center gap-2 px-4 py-3">
            {icon}{detail}
            <div className="kulo-artifact-actions flex flex-wrap items-center gap-2">
              {previewable && <Button ref={(el) => void (refs.current.expand = el)} size="sm" variant="ghost" aria-label={lbl("放大预览", "Expand preview")} onPress={() => openLarge(true)}>{tr("放大", "Expand")}</Button>}
              {openBtn}{(!previewable || (!desktop && !html)) && dlBtn}{menu}
            </div>
          </Card.Header>
        )}
        {!ui.large && errEl}
        {previewable && <div className="kulo-artifact-inline-stage" ref={setInlineStage} hidden={!ui.expanded || ui.large} />}
        {previewable && !ui.large && !isCompact && (
          <Card.Footer className="kulo-artifact-collapsed justify-center border-t border-separator px-4 py-2">
            {ui.expanded ? (
              <Button variant="ghost" size="sm" aria-expanded={ui.reading} aria-label={ui.reading ? lbl("收起阅读", "Collapse reading") : lbl("展开阅读", "Expand reading")} onPress={() => touch((u) => ({ reading: !u.reading }))}>
                <KuloIcon name={ui.reading ? "minimize" : "chevron-down"} size={16} />
                {ui.reading ? tr("收起阅读", "Collapse reading") : tr("展开阅读", "Expand reading")}
              </Button>
            ) : (
              <Button variant="ghost" size="sm" aria-label={lbl("展开预览", "Show preview")} onPress={() => touch({ expanded: true })}>{tr("展开预览", "Show preview")}</Button>
            )}
          </Card.Footer>
        )}
        {!previewable && (!isCompact || oversized) && (
          <p className="kulo-artifact-unsupported kulo-item-description m-0 px-4 pb-3">
            {oversized ? tr("文件超过 15 MB，请下载或使用默认应用打开", "File exceeds 15 MB. Download or open in default app.") : tr("此文件暂不支持内嵌预览", "Inline preview is unavailable for this file")}
          </p>
        )}
      </Card>
      {mount && previewable && createPortal(
        !refs.current.opened ? <PreviewFeedback />
          : LazyPreview ? <Suspense fallback={<PreviewFeedback />}><LazyPreview key={asset.id} asset={asset} onPreviewImage={onPreviewImage} /></Suspense>
          : kind !== "html" ? <TextPreview key={asset.id} asset={asset} markdown={kind === "markdown"} />
          : htmlRes.error ? (
            <PreviewFeedback error={htmlRes.error} onRetry={() => {
              setIframe((s) => ({ ...s, key: s.key + 1 }));
              void htmlRes.reload();
            }} />
          ) : (
            <>
              {!iframe.loaded && <PreviewFeedback />}
              {htmlRes.data && (
                <iframe
                  key={iframe.key} className="kulo-artifact-frame" title={lbl("预览", "Preview")}
                  sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={htmlRes.data}
                  onLoad={() => setIframe((s) => ({ ...s, loaded: true }))} onError={() => htmlRes.setError(tr("预览加载失败", "Failed to load preview"))}
                />
              )}
            </>
          ),
        mount,
      )}
      {modal({
        open: ui.large, size: "cover", closeLabel: tr("关闭文件预览", "Close file preview"), onClose: closeLarge,
        lockEsc: ui.composing, cls: ["flex h-full min-h-0 flex-col", "flex min-h-0 flex-1"],
        body: <div className="kulo-artifact-large-stage" ref={setLargeStage} />,
        footer: (
          <Modal.Footer className="flex flex-wrap items-end justify-between gap-2">
            {ui.target && effOnSend && <ModalFooterComposer target={ui.target} connected={effConnected} unavailableReason={effGetUnavailable?.(ui.target)} onExpandChange={(c) => setUi((u) => ({ ...u, composing: c }))} onSendToTopic={effOnSend} />}
            {errEl}
            <div className="kulo-artifact-actions ms-auto flex flex-wrap items-center gap-2">{openBtn}{dlBtn}</div>
          </Modal.Footer>
        ),
      })}
      {modal({
        open: ui.source, size: "lg", closeLabel: tr("关闭源码", "Close source"),
        onClose: () => {
          setUi((u) => ({ ...u, source: false }));
          requestAnimationFrame(() => refs.current.source?.focus({ preventScroll: true }));
        },
        body: sourceRes.error ? <PreviewFeedback error={sourceRes.error} onRetry={() => void sourceRes.reload()} />
          : sourceRes.data === null ? <PreviewFeedback loadingText={tr("正在读取源码", "Loading source")} />
          : <CodeBlock code={sourceRes.data} language="html" fileName={asset.name} />,
      })}
    </>
  );
}
