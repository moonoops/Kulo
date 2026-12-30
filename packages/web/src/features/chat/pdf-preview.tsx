/// <reference types="vite/client" />
import { Button, Spinner } from "@heroui/react";
import { useEffect, useRef, useState } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.mjs?worker&url";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { readFileAsset } from "./file-actions";
import { DocumentPages } from "./document-pages";
import { PreviewFeedback, useElementSize, useOfficeLoad } from "./office-preview-shell";
import "./pdf-preview.css";

const PDF_RESOURCES = {
  cMapUrl: import.meta.glob<string>("../../../node_modules/pdfjs-dist/cmaps/*.bcmap", { eager: true, query: "?url&no-inline", import: "default" }),
  standardFontDataUrl: import.meta.glob<string>("../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", { eager: true, query: "?url&no-inline", import: "default" }),
  wasmUrl: import.meta.glob<string>("../../../node_modules/pdfjs-dist/wasm/*.wasm", { eager: true, query: "?url&no-inline", import: "default" }),
};

export class PdfBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    if (!Object.hasOwn(PDF_RESOURCES, kind) || !/^[a-zA-Z0-9_.-]+$/.test(filename)) throw new Error("Invalid PDF resource");
    const url = Object.entries(PDF_RESOURCES[kind as keyof typeof PDF_RESOURCES]).find(([k]) => k.endsWith(`/${filename}`))?.[1];
    if (!url) throw new Error(`PDF resource unavailable: ${filename}`);
    const res = await fetch(url, { credentials: "same-origin", redirect: "error" });
    if (!res.ok) throw new Error(`Unable to load PDF resource (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

let lib: Promise<typeof import("pdfjs-dist")> | undefined;
const loadLib = () => (lib ??= import("pdfjs-dist").then((pdfjs) => {
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs;
}).catch((e: unknown) => {
  lib = undefined;
  throw e;
}));

export default function PdfPreview({ asset }: { asset: ChatAttachment }) {
  useI18n();
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [fit, setFit] = useState(1);
  const { data: doc, error, retry } = useOfficeLoad<PDFDocumentProxy>(
    [asset.id],
    async (sig, _, onDispose) => {
      const [pdfjs, res] = await Promise.all([loadLib(), readFileAsset(asset.id, sig)]);
      const data = new Uint8Array(await res.arrayBuffer());
      sig.throwIfAborted();
      const task = pdfjs.getDocument({ data, useWorkerFetch: false, BinaryDataFactory: PdfBinaryDataFactory, disableWorkerRendering: true, stopAtErrors: true });
      onDispose(() => void task.destroy().catch((e: unknown) => console.warn("Unable to release PDF preview", e)));
      const opened = await task.promise;
      if (!sig.aborted) setPage((cur) => Math.min(cur, opened.numPages));
      return opened;
    },
    { fallbackError: tr("PDF 预览失败", "Unable to preview PDF") },
  );
  if (error) return <PreviewFeedback error={error.message} onRetry={retry} />;
  if (!doc) return <PreviewFeedback loadingText={tr("正在加载 PDF", "Loading PDF")} />;

  const scale = zoom ?? fit;
  const min = Math.min(0.25, fit);
  const label = tr(`PDF 第 ${page} 页`, `PDF page ${page}`);
  const zoomControls = (
    <div className="kulo-pdf-controls">
      <Button size="sm" variant="ghost" isIconOnly isDisabled={scale <= min} aria-label={tr("缩小 PDF", "Zoom PDF out")} onPress={() => setZoom(Math.max(min, scale - 0.25))}>−</Button>
      <Button size="sm" variant="ghost" aria-label={zoom === null ? tr("PDF 适合宽度", "Fit PDF to width") : tr("PDF 适合整页", "Fit PDF page")} onPress={() => setZoom(zoom === null ? 1 : null)}>
        {zoom === null ? tr("整页", "Fit") : `${Math.round(zoom * 100)}%`}
      </Button>
      <Button size="sm" variant="ghost" isIconOnly isDisabled={scale >= 2.5} aria-label={tr("放大 PDF", "Zoom PDF in")} onPress={() => setZoom(Math.min(2.5, scale + 0.25))}>+</Button>
    </div>
  );
  return (
    <DocumentPages kind="pdf" label={label} page={page} total={doc.numPages} onPage={setPage} controls={zoomControls}>
      <PdfPage document={doc} number={page} zoom={zoom} onFit={setFit} label={label} />
    </DocumentPages>
  );
}

// PDF.js records three normalized corners per embedded image. Keep illustrations out of the
// night filter, but treat full-page scans as paper. Bound the complexity of the CSS clip.
export function pdfPaperClip(points: ArrayLike<number> | null): string | undefined {
  if (!points || points.length > 6 * 64) return;
  const holes: string[] = [];
  const pt = (x: number, y: number) => `${x * 100}% ${y * 100}%`;
  for (let i = 0; i + 5 < points.length; i += 6) {
    const x = points[i]!, y = points[i + 1]!, u = points[i + 2]!, v = points[i + 3]!, a = points[i + 4]!, b = points[i + 5]!;
    const area = Math.abs((u - x) * (b - y) - (v - y) * (a - x));
    if (!(area > 0 && area < 0.9)) continue;
    holes.push([pt(x, y), pt(u, v), pt(u + a - x, v + b - y), pt(a, b), pt(x, y), "0 0"].join(","));
  }
  return holes.length ? `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${holes.join(",")})` : undefined;
}

function PdfPage({ document, number, zoom, onFit, label }: {
  document: PDFDocumentProxy; number: number; zoom: number | null; onFit: (fit: number) => void; label: string;
}) {
  const [holder, setHolder] = useState<HTMLDivElement | null>(null);
  const refs = useRef<{ canvas: HTMLCanvasElement | null; text: HTMLDivElement | null }>({ canvas: null, text: null });
  const { width, height } = useElementSize(holder);
  const { data: page, error, retry } = useOfficeLoad<PDFPageProxy>(
    [document, number],
    async (sig, _, onDispose) => {
      const loaded = await document.getPage(number);
      if (sig.aborted) loaded.cleanup();
      else onDispose(() => loaded.cleanup());
      return loaded;
    },
    { fallbackError: tr("PDF 页面无法显示", "Unable to render PDF page") },
  );
  const [state, setState] = useState({ error: "", busy: true, attempt: 0 });
  const original = page?.getViewport({ scale: 1 });
  const ratio = original ? original.width / original.height : 1;
  const fit = width && height ? Math.min(1, height * ratio / width) : 1;
  useEffect(() => { if (page && width && height) onFit(fit); }, [fit, onFit, page, width, height]);
  const renderWidth = width * (zoom ?? fit);

  useEffect(() => {
    const { canvas, text } = refs.current;
    if (!renderWidth || !page || !canvas || !text) return;
    let alive = true, render: RenderTask | undefined, layer: TextLayer | undefined;
    setState((s) => ({ ...s, error: "", busy: true }));
    void (async () => {
      const vp = page.getViewport({ scale: renderWidth / page.getViewport({ scale: 1 }).width });
      const res = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_777_216 / (vp.width * vp.height)));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error(tr("此设备无法绘制 PDF", "This device cannot render PDF pages"));
      Object.assign(canvas, { width: Math.ceil(vp.width * res), height: Math.ceil(vp.height * res) });
      Object.assign(canvas.style, { width: `${vp.width}px`, height: `${vp.height}px` });
      text.replaceChildren();
      text.style.setProperty("--total-scale-factor", String(vp.scale));
      render = page.render({ canvas, canvasContext: ctx, viewport: vp, recordImages: true, transform: res === 1 ? undefined : [res, 0, 0, res, 0, 0] });
      await render.promise;
      if (!alive) return;
      const [pdfjs, content] = await Promise.all([loadLib(), page.getTextContent()]);
      if (!alive) return;
      layer = new pdfjs.TextLayer({ textContentSource: content, container: text, viewport: vp });
      await layer.render();
      if (alive) setState((s) => ({ ...s, busy: false }));
    })().catch((e: unknown) => {
      if (alive) setState((s) => ({ ...s, busy: false, error: e instanceof Error ? e.message : tr("PDF 页面无法显示", "Unable to render PDF page") }));
    });
    return () => {
      alive = false;
      render?.cancel();
      layer?.cancel();
    };
  }, [page, renderWidth, state.attempt]);

  if (error) return <PreviewFeedback error={error.message} onRetry={retry} />;
  if (!page) return <PreviewFeedback loadingText={tr("正在加载 PDF", "Loading PDF")} />;
  if (state.error) return <PreviewFeedback error={state.error} onRetry={() => setState((s) => ({ error: "", busy: true, attempt: s.attempt + 1 }))} />;
  return (
    <div ref={setHolder} className="kulo-pdf-viewport" style={{ aspectRatio: ratio }}>
      <div className="kulo-pdf-page" aria-busy={state.busy}>
        <canvas ref={(el) => void (refs.current.canvas = el)} aria-label={label} />
        <div className="kulo-pdf-night" aria-hidden="true" style={{ clipPath: pdfPaperClip(page.imageCoordinates) }} />
        <div ref={(el) => void (refs.current.text = el)} className="kulo-pdf-text-layer" />
        {state.busy && <div className="kulo-pdf-rendering" role="status"><Spinner size="sm" /><span className="sr-only">{tr("正在绘制 PDF 页面", "Rendering PDF page")}</span></div>}
      </div>
    </div>
  );
}
