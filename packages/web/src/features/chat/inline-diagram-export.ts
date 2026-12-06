import { DIAGRAM_DEFAULT_DARK_VARS, DIAGRAM_DEFAULT_LIGHT_VARS, extractInlineSvgsFromHtml, type DiagramSemanticTokenName } from "@kulo/protocol";

const SRGB_RE = /^(?:#[0-9a-f]{6}|rgba?\(\d{1,3},\s*\d{1,3},\s*\d{1,3}(?:,\s*(?:0|1|0?\.\d+))?\))$/i;
let colorCtx: CanvasRenderingContext2D | null | undefined;

function getColorContext(): CanvasRenderingContext2D | null {
  if (colorCtx !== undefined) return colorCtx;
  if (typeof document === "undefined") return (colorCtx = null);
  try { return (colorCtx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })); }
  catch { return (colorCtx = null); }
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
    return a / 255 >= 0.996 ? `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch { return fallback; }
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

function parseSvgViewBox(svg: string): [number, number, number, number] {
  const m = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(svg);
  const n = (m?.[1] ?? m?.[2])?.trim().split(/[\s,]+/).map(Number);
  return n && n.length === 4 && n.every(Number.isFinite) && n[2]! > 0 && n[3]! > 0 ? (n as [number, number, number, number]) : [0, 0, 960, 540];
}
const safeBaseName = (title: string) => Array.from(title.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/g, "_").replace(/\s+/g, " ").trim()).slice(0, 100).join("").trim() || "diagram";

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: fileName });
  document.body.append(a);
  try { a.click(); } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function materializeStandaloneDiagramSvg(
  htmlDocument: string, vars: Record<DiagramSemanticTokenName, string>, options: { pixelScale?: number; maxDimension?: number } = {},
): { svg: string; width: number; height: number } {
  const extracted = extractInlineSvgsFromHtml(htmlDocument)[0];
  if (!extracted) throw new Error("未找到可导出的图示内容。");
  const [minX, minY, vbW, vbH] = parseSvgViewBox(extracted);
  const scale = options.maxDimension ? Math.min(options.pixelScale ?? 2, options.maxDimension / Math.max(vbW, vbH, 1)) : (options.pixelScale ?? 1);
  const width = Math.max(1, Math.round(vbW * scale));
  const height = Math.max(1, Math.round(vbH * scale));
  const resolved = extracted
    .replace(/var\(\s*(--d-[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)/gi, (_m, name: string, fb?: string) => {
      const key = name.toLowerCase() as DiagramSemanticTokenName;
      return Object.hasOwn(vars, key) ? vars[key] : (fb?.trim() || "currentColor");
    })
    .replace(/\bdata-motion-visible\s*=\s*(?:"false"|'false')/gi, 'data-motion-visible="true"')
    .replace(/<svg\b([^>]*)>/i, (_full, rawAttrs: string) => {
      const attrs = rawAttrs.replace(/\s+\b(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
      return `<svg${attrs}${/\bxmlns\s*=/i.test(attrs) ? "" : ' xmlns="http://www.w3.org/2000/svg"'} width="${width}" height="${height}">`;
    });
  const bg = `<rect x="${minX}" y="${minY}" width="${vbW}" height="${vbH}" fill="${vars["--d-paper"]}"/>`;
  const lead = /^(<svg\b[^>]*>(?:\s*<title\b[^>]*>[\s\S]*?<\/title>)?(?:\s*<desc\b[^>]*>[\s\S]*?<\/desc>)?)/i;
  return { svg: lead.test(resolved) ? resolved.replace(lead, `$1${bg}`) : resolved.replace(/<svg\b[^>]*>/i, (o) => `${o}${bg}`), width, height };
}

export function exportDiagramAsSvg(htmlDocument: string, title: string, vars: Record<DiagramSemanticTokenName, string>): void {
  downloadBlob(new Blob([materializeStandaloneDiagramSvg(htmlDocument, vars).svg], { type: "image/svg+xml;charset=utf-8" }), `${safeBaseName(title)}.svg`);
}

export async function exportDiagramAsPng(htmlDocument: string, title: string, vars: Record<DiagramSemanticTokenName, string>): Promise<void> {
  const { svg, width, height } = materializeStandaloneDiagramSvg(htmlDocument, vars, { pixelScale: 2, maxDimension: 4096 });
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = Object.assign(new Image(), { decoding: "async", onload: () => resolve(image), onerror: () => reject(new Error("图片生成失败，请改用「存为矢量图」。")), src: svgUrl });
    });
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境无法生成图片，请改用「存为矢量图」。");
    ctx.fillStyle = vars["--d-paper"];
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("图片导出失败，请改用「存为矢量图」。"))), "image/png"));
    downloadBlob(pngBlob, `${safeBaseName(title)}.png`);
  } finally { URL.revokeObjectURL(svgUrl); }
}
