import { Button, Modal, Tooltip } from "@heroui/react";
import type { ChatAttachment } from "@kulo/protocol";
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type MouseEvent, type PointerEvent,
} from "react";
import { useResolvedAppearanceMode } from "../../kulo-appearance";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction } from "../../lib/async-hooks";
import { useImageRefresh } from "../../lib/use-image-refresh";
import { desktopFileBridge, extractUploadAssetId, openFileInDefaultApp, saveImageAsset } from "./file-actions";
import { formatAssetSize } from "./file-header";
import { useElementSize } from "./office-preview-shell";
import "./image-lightbox.css";

export interface PreviewSize { width: number; height: number }
export interface ImagePreviewSource { asset?: ChatAttachment; src: string; name: string; size?: number; width?: number; height?: number }
export interface PreviewableImage extends ImagePreviewSource { gallery?: ImagePreviewSource[]; index?: number }
type Pan = { x: number; y: number };
type View = { failed: boolean; loaded: boolean; attempt: number; dragging: boolean; animate: boolean; natural: PreviewSize | null; scale: number | null; pan: Pan };
type Gesture =
  | { kind: "single"; id: number; startX: number; startY: number; pan: Pan; onBackdrop: boolean; moved: boolean }
  | { kind: "pinch"; dist: number; mid: Pan; scale: number; pan: Pan };

const PAD = 24;
const MAX_SCALE = 8;
const CHROME_INSET_Y = 104;
const DRAG_THRESHOLD = 4;
const DIRS: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
const EMPTY: View = { failed: false, loaded: false, attempt: 0, dragging: false, animate: false, natural: null, scale: null, pan: { x: 0, y: 0 } };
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
export function zoomPreviewAtPoint(pan: Pan, img: PreviewSize, vp: PreviewSize, curScale: number, nextScale: number, origin: Pan): Pan {
  if (curScale <= 0) return { x: 0, y: 0 };
  const ratio = nextScale / curScale;
  return constrainPreviewPan({ x: origin.x - (origin.x - pan.x) * ratio, y: origin.y - (origin.y - pan.y) * ratio }, img, vp, nextScale);
}
export const safeContentUrl = (v: string, allowBlob = false) =>
  !v || /[\u0000-\u0020\\]/.test(v) ? undefined
    : (v.startsWith("/") && !v.startsWith("//")) || /^https?:\/\//i.test(v) || (allowBlob && /^blob:https?:\/\//i.test(v)) ? v : undefined;

export function usePaperTheme() {
  const appTheme = useResolvedAppearanceMode();
  const [state, setState] = useState<{ theme: "light" | "dark"; dark: boolean }>(() => ({ theme: appTheme, dark: appTheme === "dark" }));
  if (state.theme !== appTheme) setState({ theme: appTheme, dark: appTheme === "dark" });
  const dark = state.theme === appTheme ? state.dark : appTheme === "dark";
  return { dark, toggle: () => setState({ theme: appTheme, dark: !dark }) };
}

const fitViewport = (vp: PreviewSize, topH: number, dockH: number): PreviewSize => {
  const dynamic = topH > 0 || dockH > 0 ? Math.max(topH, dockH + 16) * 2 : CHROME_INSET_Y;
  const insetY = vp.height > 240 ? Math.max(CHROME_INSET_Y, dynamic) : Math.min(CHROME_INSET_Y, Math.floor(vp.height * 0.25));
  return { width: vp.width, height: vp.height <= 0 ? 0 : Math.max(1, vp.height - insetY) };
};
const toggleScaleTarget = (fit: number) => (fit < 0.99 ? 1 : 2);
const pointerOffset = (stage: HTMLElement, clientX: number, clientY: number): Pan => {
  const rect = stage.getBoundingClientRect();
  return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
};
const capturePointer = (el: HTMLElement, id: number) => {
  if (typeof el.setPointerCapture !== "function") return;
  try {
    el.setPointerCapture(id);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
};
const releasePointer = (el: HTMLElement | null, id: number) => {
  if (el && typeof el.hasPointerCapture === "function" && el.hasPointerCapture(id)) el.releasePointerCapture(id);
};

export function ImageLightbox({ image, onClose }: { image: PreviewableImage | null; onClose: () => void }) {
  const { locale } = useI18n();
  const retained = useRef<PreviewableImage | null>(image);
  if (image) retained.current = image;
  const shown = image ?? retained.current;
  const [index, setIndex] = useState(0);
  const { dark, toggle: togglePaper } = usePaperTheme();
  const [view, setView] = useState<View>(EMPTY);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [topbar, setTopbar] = useState<HTMLDivElement | null>(null);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const vp = useElementSize(stage);
  const topSize = useElementSize(topbar);
  const dockSize = useElementSize(dock);
  const refs = useRef<{
    pointers: Map<number, Pan>;
    gesture: Gesture | null;
    suppressBackdropClick: boolean;
    actionCtrl: AbortController | null;
  }>({ pointers: new Map(), gesture: null, suppressBackdropClick: false, actionCtrl: null });
  const { busy, error: actionError, setError: setActionError, run: runAction } = useKeyedAction(tr("图片操作失败，请重试", "Image action failed. Please retry"));
  useLayoutEffect(() => void (image && setIndex(image.index ?? 0)), [image]);

  const gallery = shown?.gallery?.length ? shown.gallery : shown ? [shown] : [];
  const current = gallery[index] ?? shown;
  const src = current ? safeContentUrl(current.src, true) : undefined;
  const uploadId = current?.asset?.id ?? (src ? extractUploadAssetId(src) : undefined);
  const desktop = desktopFileBridge();
  const refresh = useImageRefresh(image ? src : undefined);
  const fit = view.natural ? fitPreviewScale(view.natural, fitViewport(vp, topSize.height, dockSize.height)) : 1;
  const scale = view.scale ?? fit;
  const lim = view.natural ? previewPanLimits(view.natural, vp, scale) : { x: 0, y: 0 };
  const ready = view.loaded && view.natural !== null && vp.width > 0 && vp.height > 0;
  const canPan = ready && (lim.x > 0 || lim.y > 0);

  const live = useRef({ vp, fit, ready, canPan });
  live.current = { vp, fit, ready, canPan };

  const resetGesture = useCallback(() => {
    for (const id of refs.current.pointers.keys()) releasePointer(stage, id);
    refs.current.pointers.clear();
    refs.current.gesture = null;
    setView((v) => (v.dragging ? { ...v, dragging: false } : v));
  }, [stage]);

  useLayoutEffect(() => {
    refs.current.actionCtrl?.abort();
    setActionError(undefined);
    setView(EMPTY);
    resetGesture();
  }, [src, resetGesture, setActionError]);

  useEffect(() => () => refs.current.actionCtrl?.abort(), []);

  useLayoutEffect(() => {
    if (!view.natural) return;
    const nat = view.natural;
    setView((v) => {
      const next = constrainPreviewPan(v.pan, nat, vp, v.scale ?? fit);
      return next.x === v.pan.x && next.y === v.pan.y ? v : { ...v, pan: next };
    });
  }, [view.natural, vp, fit, scale]);

  // Smooth wheel and trackpad pinch zoom anchored at the cursor.
  useEffect(() => {
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      const { vp: curVp, fit: curFit, ready: isReady } = live.current;
      if (!isReady) return;
      const rawDy = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      if (rawDy === 0) return;
      e.preventDefault();
      const clampedDy = Math.max(-240, Math.min(240, rawDy));
      const factor = Math.exp(-clampedDy * (e.ctrlKey || e.metaKey ? 0.01 : 0.0022));
      const origin = pointerOffset(stage, e.clientX, e.clientY);
      setView((v) => {
        if (!v.natural) return v;
        const curScale = v.scale ?? curFit;
        const next = constrainPreviewScale(curScale * factor, curFit);
        if (Math.abs(next - curScale) < 1e-4) return v;
        const snapToFit = curScale > curFit && next <= curFit && Math.abs(next - curFit) / curFit < 0.03;
        if (snapToFit) return { ...v, scale: null, pan: { x: 0, y: 0 }, animate: false };
        return { ...v, scale: next, pan: zoomPreviewAtPoint(v.pan, v.natural, curVp, curScale, next, origin), animate: false };
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stage]);

  const move = (step: number) => setIndex((v) => (v + step + gallery.length) % gallery.length);

  const setZoom = (next: number | null, opts?: { animate?: boolean; origin?: Pan }) => {
    const ns = next === null ? null : constrainPreviewScale(next, fit);
    const vis = ns ?? fit;
    const active = document.activeElement;
    const zoomAction = active instanceof HTMLElement ? active.dataset.zoomAction : undefined;
    if ((zoomAction === "out" && vis <= Math.min(fit, 0.1)) || (zoomAction === "in" && vis >= MAX_SCALE)) {
      stage?.focus({ preventScroll: true });
    }
    resetGesture();
    const animate = opts?.animate ?? true;
    setView((v) => {
      if (!v.natural || ns === null) return { ...v, scale: ns, pan: { x: 0, y: 0 }, animate };
      const curScale = v.scale ?? fit;
      const pan = opts?.origin ? zoomPreviewAtPoint(v.pan, v.natural, vp, curScale, ns, opts.origin) : constrainPreviewPan(v.pan, v.natural, vp, ns);
      return { ...v, scale: ns, pan, animate };
    });
  };

  const toggleFitOrActual = (origin?: Pan) => {
    if (!ready) return;
    if (view.scale === null) setZoom(toggleScaleTarget(fit), { animate: true, origin });
    else setZoom(null, { animate: true });
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    refs.current.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (refs.current.pointers.size === 2 && ready && view.natural && stage) {
      const [p1, p2] = [...refs.current.pointers.values()];
      const dist = Math.max(1, Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y));
      const mid = pointerOffset(stage, (p1!.x + p2!.x) / 2, (p1!.y + p2!.y) / 2);
      refs.current.suppressBackdropClick = true;
      refs.current.gesture = { kind: "pinch", dist, mid, scale, pan: view.pan };
      for (const id of refs.current.pointers.keys()) capturePointer(stage, id);
      setView((v) => ({ ...v, dragging: true, animate: false }));
      return;
    }
    if (refs.current.pointers.size === 1) {
      const onBackdrop = e.target === e.currentTarget;
      refs.current.suppressBackdropClick = !onBackdrop;
      refs.current.gesture = {
        kind: "single", id: e.pointerId, startX: e.clientX, startY: e.clientY,
        pan: view.pan, onBackdrop, moved: false,
      };
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!refs.current.pointers.has(e.pointerId)) return;
    refs.current.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = refs.current.gesture;
    if (!g) return;
    if (g.kind === "pinch" && refs.current.pointers.size >= 2 && view.natural && stage) {
      const [p1, p2] = [...refs.current.pointers.values()];
      const dist = Math.max(1, Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y));
      const mid = pointerOffset(stage, (p1!.x + p2!.x) / 2, (p1!.y + p2!.y) / 2);
      const nextScale = constrainPreviewScale(g.scale * (dist / g.dist), fit);
      const anchored = zoomPreviewAtPoint(g.pan, view.natural, vp, g.scale, nextScale, g.mid);
      const pan = constrainPreviewPan({ x: anchored.x + mid.x - g.mid.x, y: anchored.y + mid.y - g.mid.y }, view.natural, vp, nextScale);
      setView((v) => ({ ...v, scale: nextScale, pan, dragging: true, animate: false }));
      return;
    }
    if (g.kind === "single" && g.id === e.pointerId) {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (!g.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      g.moved = true;
      refs.current.suppressBackdropClick = true;
      if (!canPan || !view.natural) return;
      if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) capturePointer(e.currentTarget, e.pointerId);
      const pan = constrainPreviewPan({ x: g.pan.x + dx, y: g.pan.y + dy }, view.natural, vp, scale);
      setView((v) => ({ ...v, pan, dragging: true, animate: false }));
    }
  };

  const endPointer = (e: PointerEvent<HTMLDivElement>) => {
    refs.current.pointers.delete(e.pointerId);
    releasePointer(e.currentTarget, e.pointerId);
    const g = refs.current.gesture;
    if ((g?.kind === "single" && g.id === e.pointerId) || refs.current.pointers.size === 0) {
      refs.current.gesture = null;
      setView((v) => (v.dragging ? { ...v, dragging: false } : v));
    }
  };

  const onStageClick = (e: MouseEvent<HTMLDivElement>) => {
    const suppressed = refs.current.suppressBackdropClick;
    refs.current.suppressBackdropClick = false;
    if (!suppressed && e.target === e.currentTarget) onClose();
  };

  const onImageDoubleClick = (e: MouseEvent<HTMLImageElement>) => {
    if (!ready || !stage) return;
    e.preventDefault();
    toggleFitOrActual(pointerOffset(stage, e.clientX, e.clientY));
  };

  const onDialogKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (ready && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "0" || e.key === "1")) {
      e.preventDefault();
      if (e.key === "0") setZoom(null, { animate: true });
      else if (e.key === "1") setZoom(1, { animate: true });
      else setZoom(e.key === "-" ? scale / 1.25 : scale * 1.25, { animate: true });
      return;
    }
    if (canPan && view.natural && DIRS[e.key]) {
      e.preventDefault();
      const [dx, dy] = DIRS[e.key]!;
      const step = e.shiftKey ? 120 : 48;
      const nat = view.natural;
      setView((v) => ({ ...v, animate: false, pan: constrainPreviewPan({ x: v.pan.x + dx * step, y: v.pan.y + dy * step }, nat, vp, scale) }));
      return;
    }
    if (gallery.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      move(e.key === "ArrowLeft" ? -1 : 1);
    }
  };

  const imageName = current?.name ?? tr("图片", "Image");
  const runFileOp = (op: "save" | "open" | "reveal") => void runAction(op, async () => {
    if (!current || !src) return;
    refs.current.actionCtrl?.abort();
    const ctrl = refs.current.actionCtrl = new AbortController();
    if (op === "save") await saveImageAsset({ asset: current.asset, src, name: imageName }, ctrl.signal);
    else if (op === "reveal" && uploadId) await desktop?.revealFile?.(uploadId);
    else if (op === "open" && uploadId) await openFileInDefaultApp(uploadId, ctrl.signal);
  });

  const dimsW = view.natural?.width ?? current?.width;
  const dimsH = view.natural?.height ?? current?.height;
  const meta = [dimsW && dimsH ? `${dimsW} × ${dimsH}` : "", formatAssetSize(current?.size)].filter(Boolean).join(" · ");
  const scaleText = ready ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: scale < 0.01 ? 2 : 0 }).format(scale * 100)}%` : "—";
  const toggleHint = view.scale === null
    ? (fit < 0.99 ? tr("切换到 100% 原始尺寸", "Switch to 100% actual size") : tr("放大到 200%", "Zoom to 200%"))
    : tr("适应窗口", "Fit to window");
  const paperLabel = dark ? tr("切换到浅色底", "Use light background") : tr("切换到深色底", "Use dark background");
  const openLabel = tr("在默认应用打开", "Open in default app");
  const revealLabel = tr("在 Finder 中显示", "Show in Finder");
  const saveLabel = tr("另存为", "Save as");
  const labelFor = (action: string) => tr(`${action}：${imageName}`, `${action}: ${imageName}`);

  return (
    <Modal.Backdrop variant="blur" className="kulo-chat-preview-backdrop" isOpen={image !== null} onOpenChange={(open) => void (!open && onClose())}>
      <Modal.Container size="full" placement="center" className="kulo-chat-preview-container">
        <div className="kulo-chat-preview-events" onKeyDown={onDialogKeyDown}>
          <Modal.Dialog className="kulo-chat-preview-dialog" aria-label={tr("图片预览", "Image preview")}>
            <Modal.Heading className="sr-only">{imageName}</Modal.Heading>
            <div ref={setTopbar} className="kulo-chat-preview-topbar">
              <div className="kulo-chat-preview-pill kulo-chat-preview-info">
                <span className="kulo-chat-preview-name" title={imageName}>{imageName}</span>
                {meta && <span className="kulo-chat-preview-meta">{meta}</span>}
              </div>
              <div className="kulo-chat-preview-pill kulo-chat-preview-close-wrap">
                <Button size="sm" variant="ghost" isIconOnly aria-label={tr("关闭图片预览", "Close image preview")} onPress={onClose}>
                  <KuloIcon name="close" size={18} />
                </Button>
              </div>
            </div>

            <div
              ref={setStage}
              className="kulo-chat-preview-stage"
              data-paper={dark ? "dark" : "light"}
              data-pannable={canPan || undefined}
              data-dragging={view.dragging || undefined}
              tabIndex={0}
              role="region"
              aria-label={tr("图片画布", "Image canvas")}
              aria-keyshortcuts="+ - 0 1 ArrowLeft ArrowRight ArrowUp ArrowDown"
              onClick={onStageClick}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endPointer}
              onPointerCancel={endPointer}
              onLostPointerCapture={endPointer}
            >
              {src && !view.failed ? (
                <>
                  <img
                    key={`${src}:${view.attempt}`}
                    className="kulo-chat-preview-image"
                    src={src}
                    alt={imageName}
                    draggable={false}
                    data-ready={ready || undefined}
                    data-animate={view.animate && !view.dragging ? "true" : undefined}
                    style={{ width: view.natural?.width, height: view.natural?.height, transform: `translate(calc(-50% + ${view.pan.x}px), calc(-50% + ${view.pan.y}px)) scale(${scale})` }}
                    onDoubleClick={onImageDoubleClick}
                    onLoad={(e) => {
                      const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                      setView((v) => ({ ...v, natural: { width, height }, loaded: true, animate: false }));
                    }}
                    onError={() => setView((v) => ({ ...v, failed: true, loaded: false }))}
                  />
                  {!ready && (
                    <div className="kulo-chat-preview-status" role="status">{tr("加载中…", "Loading…")}</div>
                  )}
                </>
              ) : (
                <div className="kulo-chat-preview-status" role="status">
                  <span>{tr("图片无法显示", "Image unavailable")}</span>
                  {src && (
                    <Button size="sm" variant="secondary" onPress={() => refresh(() => setView((v) => ({ ...v, failed: false, attempt: v.attempt + 1 })))}>
                      {tr("重试", "Retry")}
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div ref={setDock} className="kulo-chat-preview-dock">
              {actionError && <p className="kulo-chat-preview-error" role="alert">{actionError}</p>}
              <div className="kulo-chat-preview-toolbar">
                {gallery.length > 1 && (
                  <>
                    <div className="kulo-chat-preview-group" role="group" aria-label={tr("切换图片", "Switch image")}>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={tr("上一张图片", "Previous image")} onPress={() => move(-1)}>
                        <KuloIcon name="arrow-left" size={16} />
                      </Button>
                      <span className="kulo-chat-preview-counter" aria-live="polite">{index + 1} / {gallery.length}</span>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={tr("下一张图片", "Next image")} onPress={() => move(1)}>
                        <KuloIcon name="chevron-right" size={16} />
                      </Button>
                    </div>
                    <span className="kulo-chat-preview-divider" aria-hidden="true" />
                  </>
                )}

                <div className="kulo-chat-preview-group" role="group" aria-label={tr("图片缩放", "Image zoom")}>
                  <Tooltip delay={400}>
                    <Button
                      data-zoom-action="out"
                      size="sm" variant="ghost" isIconOnly
                      aria-label={tr("缩小图片", "Zoom out")}
                      isDisabled={!ready || scale <= Math.min(fit, 0.1)}
                      onPress={() => setZoom(scale / 1.25, { animate: true })}
                    >
                      <KuloIcon name="minimize" size={16} />
                    </Button>
                    <Tooltip.Content>{tr("缩小", "Zoom out")}</Tooltip.Content>
                  </Tooltip>
                  <Tooltip delay={400}>
                    <Button
                      size="sm" variant="ghost" className="kulo-chat-preview-scale-btn"
                      isDisabled={!ready}
                      aria-label={tr(`缩放 ${scaleText}，${toggleHint}`, `Zoom ${scaleText}, ${toggleHint}`)}
                      onPress={() => toggleFitOrActual()}
                    >
                      {scaleText}
                    </Button>
                    <Tooltip.Content>{toggleHint}</Tooltip.Content>
                  </Tooltip>
                  <Tooltip delay={400}>
                    <Button
                      data-zoom-action="in"
                      size="sm" variant="ghost" isIconOnly
                      aria-label={tr("放大图片", "Zoom in")}
                      isDisabled={!ready || scale >= MAX_SCALE}
                      onPress={() => setZoom(scale * 1.25, { animate: true })}
                    >
                      <KuloIcon name="add" size={16} />
                    </Button>
                    <Tooltip.Content>{tr("放大", "Zoom in")}</Tooltip.Content>
                  </Tooltip>
                </div>

                <span className="kulo-chat-preview-divider" aria-hidden="true" />

                <div className="kulo-chat-preview-group" role="group" aria-label={tr("图片操作", "Image actions")}>
                  <Tooltip delay={400}>
                    <Button size="sm" variant="ghost" isIconOnly aria-label={labelFor(paperLabel)} onPress={togglePaper}>
                      <KuloIcon name={dark ? "sun" : "moon"} size={18} />
                    </Button>
                    <Tooltip.Content>{paperLabel}</Tooltip.Content>
                  </Tooltip>
                  {uploadId && desktop && (
                    <Tooltip delay={400}>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={labelFor(openLabel)} isPending={busy === "open"} isDisabled={!!busy} onPress={() => runFileOp("open")}>
                        <KuloIcon name="open-file" size={18} />
                      </Button>
                      <Tooltip.Content>{openLabel}</Tooltip.Content>
                    </Tooltip>
                  )}
                  {uploadId && desktop?.revealFile && (
                    <Tooltip delay={400}>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={labelFor(revealLabel)} isPending={busy === "reveal"} isDisabled={!!busy} onPress={() => runFileOp("reveal")}>
                        <KuloIcon name="folder" size={18} />
                      </Button>
                      <Tooltip.Content>{revealLabel}</Tooltip.Content>
                    </Tooltip>
                  )}
                  {src && (
                    <Tooltip delay={400}>
                      <Button
                        size="sm" variant="ghost" className="kulo-chat-preview-save-btn"
                        aria-label={labelFor(saveLabel)}
                        isPending={busy === "save"} isDisabled={!!busy}
                        onPress={() => runFileOp("save")}
                      >
                        <KuloIcon name="save-as" size={18} />
                        <span className="kulo-chat-preview-save-label">{saveLabel}</span>
                      </Button>
                      <Tooltip.Content>{saveLabel}</Tooltip.Content>
                    </Tooltip>
                  )}
                </div>
              </div>
            </div>
          </Modal.Dialog>
        </div>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
