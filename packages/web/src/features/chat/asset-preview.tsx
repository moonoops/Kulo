import { Button, Link, Modal } from "@heroui/react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { ensureMediaSession, resolveAssetUrl } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useElementSize } from "./office-preview-shell";
import "./chat-content.css";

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
  const retry = () => refreshUpload(src, () => {
    if (activeSrc.current === src) setLoad((c) => transitionAssetImageRetry(c, src));
  });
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
  useLayoutEffect(() => { if (image) setIndex(image.index ?? 0); }, [image]);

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
      const [[dx, dy], step, nat] = [DIRS[e.key]!, e.shiftKey ? 120 : 48, view.natural];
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
    <Modal.Backdrop isOpen={image !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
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
                      onLoad={(e) => {
                        const natural = { width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight };
                        setView((v) => ({ ...v, natural, loaded: true }));
                      }}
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
                <Button ref={(el) => { refs.current.out = el; }} size="sm" variant="ghost" isIconOnly aria-label={tr("缩小图片", "Zoom out")} isDisabled={!ready || scale <= Math.min(fit, 0.1)} onPress={() => setZoom(scale / 1.25)}>
                  <span aria-hidden="true">−</span>
                </Button>
                <output className="kulo-chat-preview-scale" aria-label={tr("图片缩放比例", "Image zoom level")}>{scaleText}</output>
                <Button ref={(el) => { refs.current.in = el; }} size="sm" variant="ghost" isIconOnly aria-label={tr("放大图片", "Zoom in")} isDisabled={!ready || scale >= MAX_SCALE} onPress={() => setZoom(scale * 1.25)}>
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
