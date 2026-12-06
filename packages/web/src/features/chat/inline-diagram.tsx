import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Modal } from "@heroui/react";
import { diagramTitleFromName, type ChatAttachment } from "@kulo/protocol";
import { createPortal } from "react-dom";
import { useKuloAppearance } from "../../kulo-appearance";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { prepareHtmlPreview, readFileAsset } from "./file-actions";
import { exportDiagramAsPng, exportDiagramAsSvg, readHostDiagramThemeVars } from "./inline-diagram-export";
import { listenAll, useReducedContentMotion } from "./use-content-motion";
import "./inline-diagram.css";

function movePreview(node: HTMLElement | null, target: HTMLElement | null): void {
  if (!node || !target || node.parentElement === target) return;
  const parent = target as HTMLElement & { moveBefore?: (node: Node, before: Node | null) => void };
  if (node.isConnected && target.isConnected && parent.moveBefore) parent.moveBefore(node, null);
  else target.appendChild(node);
}

interface DiagramState {
  near: boolean; previewUrl?: string; previewError: string; attempt: number;
  loaded: boolean; ready: boolean; height?: number; large: boolean; exporting?: "png" | "svg"; exportError: string;
}

export function InlineDiagram({ asset, fallbackText }: { asset: ChatAttachment; fallbackText?: string }) {
  const { language } = useI18n();
  const { resolved, effectiveCustomization } = useKuloAppearance();
  const reduceMotion = useReducedContentMotion();
  const title = diagramTitleFromName(asset.name);
  const locale = language === "en" ? "en" : "zh";
  const [st, setSt] = useState<DiagramState>({ near: false, previewError: "", attempt: 0, loaded: false, ready: false, large: false, exportError: "" });
  const patch = useCallback((p: Partial<DiagramState>) => setSt((c) => ({ ...c, ...p })), []);
  const [inlineStage, setInlineStage] = useState<HTMLDivElement | null>(null);
  const [largeStage, setLargeStage] = useState<HTMLDivElement | null>(null);
  const [mount] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const rootRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const ioRef = useRef<{ html?: string; abort?: AbortController }>({});

  useEffect(() => {
    ioRef.current.html = undefined;
    return () => ioRef.current.abort?.abort();
  }, [asset.id]);
  useEffect(() => {
    if (st.near || !rootRef.current) return;
    if (typeof IntersectionObserver === "undefined") return patch({ near: true });
    const obs = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      patch({ near: true });
      obs.disconnect();
    }, { rootMargin: "400px" });
    obs.observe(rootRef.current);
    return () => obs.disconnect();
  }, [st.near, patch]);
  useEffect(() => listenAll([
    [window, "kulo:reveal-file", (e) => {
      if ((e as CustomEvent<{ assetId?: string }>).detail?.assetId !== asset.id) return;
      patch({ near: true });
      rootRef.current?.scrollIntoView?.({ block: "nearest" });
    }],
    [window, "message", (e) => {
      const me = e as MessageEvent;
      if (!iframeRef.current?.contentWindow || me.source !== iframeRef.current.contentWindow) return;
      const d = me.data as { type?: unknown; height?: unknown } | null;
      if (!d || typeof d !== "object" || (d.type !== "kulo:diagram-ready" && d.type !== "kulo:diagram-height")) return;
      const height = typeof d.height === "number" && Number.isFinite(d.height) && d.height > 0 && !st.large ? Math.max(140, Math.min(560, Math.ceil(d.height))) : undefined;
      patch({ ...(height !== undefined ? { height } : {}), ...(d.type === "kulo:diagram-ready" ? { ready: true } : {}) });
    }],
  ]), [asset.id, st.large, patch]);
  useEffect(() => {
    if (!st.near) return;
    const ctrl = new AbortController();
    patch({ previewError: "", previewUrl: undefined, loaded: false, ready: false });
    void prepareHtmlPreview(asset.id, ctrl.signal).then(
      (previewUrl) => { if (!ctrl.signal.aborted) patch({ previewUrl }); },
      (err: unknown) => { if (!ctrl.signal.aborted) patch({ previewError: err instanceof Error ? err.message : tr("图示暂时无法显示", "Diagram temporarily unavailable") }); },
    );
    return () => ctrl.abort();
  }, [asset.id, st.near, st.attempt, patch]);

  const postTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage({ type: "kulo:diagram-theme", theme: resolved, reduceMotion, expanded: st.large, locale, vars: readHostDiagramThemeVars(resolved) }, "*");
  }, [resolved, reduceMotion, st.large, locale, effectiveCustomization]);

  useEffect(() => { if (st.loaded) postTheme(); }, [st.loaded, postTheme]);
  useEffect(() => {
    if (!st.loaded || st.ready) return;
    const timer = setTimeout(() => patch({ ready: true }), 1500);
    return () => clearTimeout(timer);
  }, [st.loaded, st.ready, patch]);
  useLayoutEffect(() => {
    if (mount) mount.className = "kulo-inline-diagram-mount";
    movePreview(mount, st.large ? largeStage : inlineStage);
  }, [mount, st.large, inlineStage, largeStage]);

  const runExport = async (format: "png" | "svg") => {
    if (st.exporting) return;
    ioRef.current.abort?.abort();
    const ctrl = new AbortController();
    ioRef.current.abort = ctrl;
    patch({ exporting: format, exportError: "" });
    try {
      const html = ioRef.current.html ?? await (await readFileAsset(asset.id, ctrl.signal)).text();
      if (ctrl.signal.aborted) return;
      ioRef.current.html = html;
      const vars = readHostDiagramThemeVars(resolved);
      if (format === "svg") exportDiagramAsSvg(html, title, vars);
      else await exportDiagramAsPng(html, title, vars);
    } catch (e) {
      if (!ctrl.signal.aborted) patch({ exportError: e instanceof Error ? e.message : tr("保存失败，请重试", "Export failed. Please retry.") });
    } finally {
      if (!ctrl.signal.aborted) patch({ exporting: undefined });
    }
  };

  const w = asset.width && asset.width > 0 ? Math.min(780, asset.width + 32) : undefined;
  const aspectRatio = asset.width && asset.height && asset.width > 0 && asset.height > 0 ? `${asset.width + 32} / ${asset.height + 32}` : "16 / 9";
  const stageStyle: CSSProperties = st.height ? { height: `${st.height}px` } : { aspectRatio, maxHeight: "min(62dvh, 520px)" };

  return (
    <>
      <figure ref={rootRef} className="kulo-inline-diagram" style={w ? ({ "--kulo-diagram-natural-width": `${w}px` } as CSSProperties) : undefined} data-asset-id={asset.id} data-presentation="diagram">
        <div className="kulo-inline-diagram-expand">
          <Button ref={expandBtnRef} size="sm" variant="ghost" isIconOnly aria-label={tr(`放大查看：${title}`, `Expand diagram: ${title}`)} onPress={() => patch({ near: true, large: true })}><KuloIcon name="maximize" size={16} /></Button>
        </div>
        {st.previewError ? (
          <div className="kulo-inline-diagram-fallback" role="alert">
            <p className="kulo-inline-diagram-fallback-text">{fallbackText || title}</p>
            <Button size="sm" variant="secondary" onPress={() => setSt((c) => ({ ...c, attempt: c.attempt + 1 }))}>{tr("重试", "Retry")}</Button>
          </div>
        ) : <div className="kulo-inline-diagram-stage" ref={setInlineStage} style={stageStyle} hidden={st.large} />}
      </figure>
      {mount && !st.previewError && createPortal(
        <>
          {!st.ready && <div className="kulo-inline-diagram-placeholder" aria-hidden="true" />}
          {st.previewUrl && (
            <iframe key={st.attempt} ref={iframeRef} className="kulo-inline-diagram-frame" data-ready={st.ready ? "true" : "false"} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" src={st.previewUrl} onLoad={() => {
              patch({ loaded: true });
              postTheme();
            }} onError={() => patch({ previewError: tr("图示暂时无法显示", "Diagram temporarily unavailable") })} />
          )}
        </>,
        mount,
      )}
      <Modal.Backdrop isOpen={st.large} onOpenChange={(open) => {
        if (open) return;
        movePreview(mount, inlineStage);
        patch({ large: false, exportError: "" });
        requestAnimationFrame(() => expandBtnRef.current?.focus({ preventScroll: true }));
      }}>
        <Modal.Container size="cover" scroll="inside">
          <Modal.Dialog className="kulo-inline-diagram-dialog">
            <Modal.Header><Modal.Heading>{title}</Modal.Heading><Modal.CloseTrigger aria-label={tr("关闭图示预览", "Close diagram preview")} /></Modal.Header>
            <Modal.Body className="kulo-inline-diagram-modal-body"><div className="kulo-inline-diagram-large-stage" ref={setLargeStage} /></Modal.Body>
            <Modal.Footer className="kulo-inline-diagram-modal-footer">
              {st.exportError && <p className="kulo-inline-diagram-export-error" role="alert">{st.exportError}</p>}
              <Button size="sm" variant="secondary" isDisabled={Boolean(st.exporting)} isPending={st.exporting === "png"} onPress={() => void runExport("png")}>{tr("存为图片", "Save image")}</Button>
              <Button size="sm" variant="secondary" isDisabled={Boolean(st.exporting)} isPending={st.exporting === "svg"} onPress={() => void runExport("svg")}>{tr("存为矢量图", "Save SVG")}</Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </>
  );
}
