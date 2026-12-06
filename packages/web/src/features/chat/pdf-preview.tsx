/// <reference types="vite/client" />
import { Button, Spinner } from "@heroui/react";
import { useEffect, useRef, useState } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.mjs?worker&url";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { readFileAsset } from "./file-actions";
import { OfficePagerToolbar, PreviewFeedback, useElementSize, useOfficeLoad, usePageScrollReset } from "./office-preview-shell";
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
  const [zoom, setZoom] = useState(1);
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

  return (
    <div className="kulo-pdf-preview">
      <OfficePagerToolbar
        ariaLabel={tr("PDF 阅读工具", "PDF reading controls")} className="kulo-pdf-toolbar"
        controlsClassName="kulo-pdf-controls" labelClassName="kulo-pdf-page-label"
        page={page} total={doc.numPages} prevLabel={tr("上一页", "Previous page")} nextLabel={tr("下一页", "Next page")}
        pageLabel={tr(`第 ${page} 页 / 共 ${doc.numPages} 页`, `Page ${page} / ${doc.numPages}`)} onPage={setPage}
        right={(
          <div className="kulo-pdf-controls">
            <Button size="sm" variant="ghost" isDisabled={zoom <= 0.5} aria-label={tr("缩小 PDF", "Zoom PDF out")} onPress={() => setZoom((z) => Math.max(0.5, z - 0.25))}>−</Button>
            <Button size="sm" variant="ghost" aria-label={tr("PDF 适合宽度", "Fit PDF to width")} onPress={() => setZoom(1)}>{zoom === 1 ? tr("适合宽度", "Fit width") : `${Math.round(zoom * 100)}%`}</Button>
            <Button size="sm" variant="ghost" isDisabled={zoom >= 2.5} aria-label={tr("放大 PDF", "Zoom PDF in")} onPress={() => setZoom((z) => Math.min(2.5, z + 0.25))}>+</Button>
          </div>
        )}
      />
      <PdfPage document={doc} number={page} zoom={zoom} />
    </div>
  );
}

function PdfPage({ document, number, zoom }: { document: PDFDocumentProxy; number: number; zoom: number }) {
  const [holder, setHolder] = useState<HTMLDivElement | null>(null);
  const refs = useRef<{ canvas: HTMLCanvasElement | null; text: HTMLDivElement | null }>({ canvas: null, text: null });
  const { width } = useElementSize(holder);
  const [state, setState] = useState({ error: "", busy: true, attempt: 0 });
  usePageScrollReset(holder, number);

  useEffect(() => {
    const { canvas, text } = refs.current;
    if (!width || !canvas || !text) return;
    let [alive, page, render, layer] = [true, undefined as PDFPageProxy | undefined, undefined as RenderTask | undefined, undefined as TextLayer | undefined];
    setState((s) => ({ ...s, error: "", busy: true }));
    void (async () => {
      page = await document.getPage(number);
      if (!alive) return;
      const vp = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * zoom });
      const res = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_777_216 / (vp.width * vp.height)));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error(tr("此设备无法绘制 PDF", "This device cannot render PDF pages"));
      Object.assign(canvas, { width: Math.ceil(vp.width * res), height: Math.ceil(vp.height * res) });
      Object.assign(canvas.style, { width: `${vp.width}px`, height: `${vp.height}px` });
      text.replaceChildren();
      text.style.setProperty("--total-scale-factor", String(vp.scale));
      render = page.render({ canvas, canvasContext: ctx, viewport: vp, transform: res === 1 ? undefined : [res, 0, 0, res, 0, 0] });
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
      page?.cleanup();
    };
  }, [document, number, width, zoom, state.attempt]);

  const pageLabel = tr(`PDF 第 ${number} 页`, `PDF page ${number}`);
  return (
    <div ref={setHolder} className="kulo-pdf-page-scroll scrollbar" role="region" aria-label={pageLabel} tabIndex={0}>
      {state.error && <PreviewFeedback error={state.error} onRetry={() => setState((s) => ({ ...s, attempt: s.attempt + 1 }))} />}
      <div className="kulo-pdf-page" aria-busy={state.busy}>
        <canvas ref={(el) => void (refs.current.canvas = el)} aria-label={pageLabel} />
        <div ref={(el) => void (refs.current.text = el)} className="kulo-pdf-text-layer" />
        {state.busy && <div className="kulo-pdf-rendering" role="status"><Spinner size="sm" /><span className="sr-only">{tr("正在绘制 PDF 页面", "Rendering PDF page")}</span></div>}
      </div>
    </div>
  );
}
