import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Modal } from "@heroui/react";
import {
  DIAGRAM_DEFAULT_DARK_VARS, DIAGRAM_DEFAULT_LIGHT_VARS, diagramTitleFromName,
  extractInlineSvgsFromHtml, type ChatAttachment, type DiagramSemanticTokenName,
} from "@kulo/protocol";
import { createPortal } from "react-dom";
import { useKuloAppearance } from "../../kulo-appearance";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { downloadBlob, movePreview, prepareHtmlPreview, readFileAsset } from "./file-actions";
import { listenAll, useReducedContentMotion } from "./message-motion";
import "./chat-ui.css";

const SRGB_RE = /^(?:#[0-9a-f]{6}|rgba?\(\d{1,3},\s*\d{1,3},\s*\d{1,3}(?:,\s*(?:0|1|0?\.\d+))?\))$/i;
let colorCtx: CanvasRenderingContext2D | null | undefined;
function getColorContext(): CanvasRenderingContext2D | null {
  if (colorCtx !== undefined) return colorCtx;
  if (typeof document === "undefined") return (colorCtx = null);
  try {
    return (colorCtx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true }));
  } catch {
    return (colorCtx = null);
  }
}

export function resolveCssColorToSrgb(rawValue: string | undefined | null, fallback: string): string {
  const trimmed = rawValue?.trim() ?? "";
  if (!trimmed) return fallback;
  if (SRGB_RE.test(trimmed)) return trimmed;
  const ctx = getColorContext();
  if (!ctx) return fallback;
  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = trimmed;
    if (typeof ctx.fillStyle === "string" && SRGB_RE.test(ctx.fillStyle)) return ctx.fillStyle;
    ctx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 255] = ctx.getImageData(0, 0, 1, 1).data;
    return a / 255 >= 0.996
      ? `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`
      : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch {
    return fallback;
  }
}

function withAlpha(srgb: string, alpha: number, fallback: string): string {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(srgb);
  if (hex) return `rgba(${parseInt(hex[1]!, 16)}, ${parseInt(hex[2]!, 16)}, ${parseInt(hex[3]!, 16)}, ${alpha})`;
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(srgb);
  return rgb ? `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})` : fallback;
}

export function readHostDiagramThemeVars(mode: "light" | "dark"): Record<DiagramSemanticTokenName, string> {
  const defs = mode === "dark" ? DIAGRAM_DEFAULT_DARK_VARS : DIAGRAM_DEFAULT_LIGHT_VARS;
  if (typeof window === "undefined" || typeof document === "undefined" || !window.getComputedStyle) return { ...defs };
  const style = window.getComputedStyle(document.documentElement);
  const read = (prop: string, key: DiagramSemanticTokenName) => resolveCssColorToSrgb(style.getPropertyValue(prop), defs[key]);
  const ink = read("--foreground", "--d-ink");
  const muted = read("--muted", "--d-muted");
  const accent = read("--accent", "--d-accent");
  const dark = mode === "dark";
  return {
    "--d-paper": read("--surface-secondary", "--d-paper"), "--d-paper-2": read("--surface", "--d-paper-2"),
    "--d-ink": ink, "--d-muted": muted, "--d-soft": withAlpha(muted, dark ? 0.84 : 0.78, defs["--d-soft"]),
    "--d-rule": withAlpha(ink, dark ? 0.16 : 0.13, defs["--d-rule"]), "--d-rule-solid": read("--border", "--d-rule-solid"),
    "--d-accent": accent, "--d-accent-tint": withAlpha(accent, dark ? 0.15 : 0.1, defs["--d-accent-tint"]), "--d-link": accent,
    "--d-success": read("--success", "--d-success"), "--d-warning": read("--warning", "--d-warning"), "--d-danger": read("--danger", "--d-danger"),
  };
}

const safeBaseName = (title: string) =>
  Array.from(title.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/g, "_").replace(/\s+/g, " ").trim()).slice(0, 100).join("").trim() || "diagram";

export function materializeStandaloneDiagramSvg(
  htmlDocument: string, vars: Record<DiagramSemanticTokenName, string>, options: { pixelScale?: number; maxDimension?: number } = {},
): { svg: string; width: number; height: number } {
  const extracted = extractInlineSvgsFromHtml(htmlDocument)[0];
  if (!extracted) throw new Error("未找到可导出的图示内容。");
  const m = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(extracted);
  const nums = (m?.[1] ?? m?.[2])?.trim().split(/[\s,]+/).map(Number);
  const [minX, minY, vbW, vbH] = nums && nums.length === 4 && nums.every(Number.isFinite) && nums[2]! > 0 && nums[3]! > 0 ? nums : [0, 0, 960, 540];
  const scale = options.maxDimension ? Math.min(options.pixelScale ?? 2, options.maxDimension / Math.max(vbW!, vbH!, 1)) : (options.pixelScale ?? 1);
  const width = Math.max(1, Math.round(vbW! * scale));
  const height = Math.max(1, Math.round(vbH! * scale));
  const resolved = extracted
    .replace(/var\(\s*(--d-[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)/gi, (_m, name: string, fb?: string) => {
      const key = name.toLowerCase() as DiagramSemanticTokenName;
      return Object.hasOwn(vars, key) ? vars[key] : (fb?.trim() || "currentColor");
    })
    .replace(/\bdata-motion-visible\s*=\s*(?:"false"|'false')/gi, 'data-motion-visible="true"')
    .replace(/<svg\b([^>]*)>/i, (_f, rawAttrs: string) => {
      const attrs = rawAttrs.replace(/\s+\b(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
      return `<svg${attrs}${/\bxmlns\s*=/i.test(attrs) ? "" : ' xmlns="http://www.w3.org/2000/svg"'} width="${width}" height="${height}">`;
    });
  const bg = `<rect x="${minX}" y="${minY}" width="${vbW}" height="${vbH}" fill="${vars["--d-paper"]}"/>`;
  const lead = /^(<svg\b[^>]*>(?:\s*<title\b[^>]*>[\s\S]*?<\/title>)?(?:\s*<desc\b[^>]*>[\s\S]*?<\/desc>)?)/i;
  return { svg: lead.test(resolved) ? resolved.replace(lead, `$1${bg}`) : resolved.replace(/<svg\b[^>]*>/i, (o) => `${o}${bg}`), width, height };
}

export function exportDiagramAsSvg(html: string, title: string, vars: Record<DiagramSemanticTokenName, string>): void {
  downloadBlob(new Blob([materializeStandaloneDiagramSvg(html, vars).svg], { type: "image/svg+xml;charset=utf-8" }), `${safeBaseName(title)}.svg`);
}

export async function exportDiagramAsPng(html: string, title: string, vars: Record<DiagramSemanticTokenName, string>): Promise<void> {
  const { svg, width, height } = materializeStandaloneDiagramSvg(html, vars, { pixelScale: 2, maxDimension: 4096 });
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = Object.assign(new Image(), {
        decoding: "async", onload: () => resolve(image),
        onerror: () => reject(new Error("图片生成失败，请改用「存为矢量图」。")), src: svgUrl,
      });
    });
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境无法生成图片，请改用「存为矢量图」。");
    ctx.fillStyle = vars["--d-paper"];
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const png = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error("图片导出失败，请改用「存为矢量图」。"))), "image/png"),
    );
    downloadBlob(png, `${safeBaseName(title)}.png`);
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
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
    const obs = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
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
      (previewUrl) => void (!ctrl.signal.aborted && patch({ previewUrl })),
      (err: unknown) => void (!ctrl.signal.aborted && patch({ previewError: err instanceof Error ? err.message : tr("图示暂时无法显示", "Diagram temporarily unavailable") })),
    );
    return () => ctrl.abort();
  }, [asset.id, st.near, st.attempt, patch]);

  const postTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage({ type: "kulo:diagram-theme", theme: resolved, reduceMotion, expanded: st.large, locale, vars: readHostDiagramThemeVars(resolved) }, "*");
  }, [resolved, reduceMotion, st.large, locale, effectiveCustomization]);

  useEffect(() => void (st.loaded && postTheme()), [st.loaded, postTheme]);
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
