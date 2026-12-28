import { Button, Disclosure } from "@heroui/react";
import { useState, type KeyboardEvent } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { PreviewableImage } from "./asset-preview";
import {
  BlobUrlRegistry, clampInt, fetchOfficeArchive, isXmlTrue, OfficeArchive, OfficePreviewError,
  parseRelationships, relPath, resolveRelImage, xAttrAt, xChild, xDesc, xKidsAt, xmlAttr,
  xmlEffectiveChildren as kids, xmlLocalName, xPath, xText, type ResolvedOfficeImage,
} from "./office-archive";
import {
  OfficeImage, OfficeNotice, OfficePagerToolbar, OfficeTable, PreviewFeedback,
  useOfficeLightbox, useOfficeLoad, usePageScrollReset,
} from "./office-preview-shell";
import "./chat-ui.css";

const MAX_SLIDES = 200;
const SKIP_PH = new Set(["sldNum", "dt", "ftr", "hdr"]);
type TextLine = { text: string; level: number; bullet: boolean };
type TableCell = { text: string; rowSpan: number; colSpan: number };
type Block =
  | { kind: "text"; lines: TextLine[] }
  | { kind: "table"; rows: (TableCell | null)[][] }
  | { kind: "image"; image: ResolvedOfficeImage; alt: string }
  | { kind: "chart"; title?: string };
type SlideData = { number: number; title?: string; subtitle?: string; blocks: Block[]; notes?: string; images: ResolvedOfficeImage[]; omittedImages: number };
type Pos = { x?: number; y?: number };
type Item = Pos & { role: "title" | "subtitle" | "body"; order: number; block: Block };

const readOff = (el: Element, ...path: string[]): Pos => {
  const off = xPath(el, ...path, "off");
  const x = off ? Number(xmlAttr(off, "x")) : NaN;
  const y = off ? Number(xmlAttr(off, "y")) : NaN;
  return { x: Number.isFinite(x) ? x : undefined, y: Number.isFinite(y) ? y : undefined };
};
const pText = (pEl: Element) => kids(pEl).map((c) => {
  const n = xmlLocalName(c);
  return n === "r" || n === "fld" ? kids(c, "t").map((t) => t.textContent ?? "").join("") : n === "br" ? "\n" : "";
}).join("");
const paraTexts = (tx?: Element) => kids(tx, "p").map((p) => pText(p).trim()).filter(Boolean);
const txLines = (txBody: Element, isBodyPh: boolean): TextLine[] =>
  kids(txBody, "p").flatMap((p) => {
    const text = pText(p).trim();
    if (!text) return [];
    const pPr = xChild(p, "pPr");
    return [{
      text, level: clampInt(xmlAttr(pPr, "lvl"), 0, 1, 4),
      bullet: !xPath(pPr, "buNone") && (Boolean(xPath(pPr, "buChar") || xPath(pPr, "buAutoNum")) || isBodyPh),
    }];
  });
const extractTable = (tblEl: Element): (TableCell | null)[][] =>
  kids(tblEl, "tr").map((tr) =>
    kids(tr, "tc").map((tc): TableCell | null =>
      isXmlTrue(xmlAttr(tc, "hMerge")) || isXmlTrue(xmlAttr(tc, "vMerge")) ? null : {
        text: paraTexts(xChild(tc, "txBody")).join("\n"),
        rowSpan: clampInt(xmlAttr(tc, "rowSpan"), 1, 2),
        colSpan: clampInt(xmlAttr(tc, "gridSpan"), 1, 2),
      },
    ),
  ).filter((r) => r.length > 0);

export class PptxDeckSession {
  readonly meta: { slideCount: number; totalSlides: number; truncatedSlides: boolean };
  private readonly cache = new Map<number, SlideData>();
  private constructor(
    private readonly ar: OfficeArchive,
    private readonly paths: string[],
    total: number,
    private readonly media: BlobUrlRegistry,
    private readonly dp?: DOMParser,
  ) {
    this.meta = { slideCount: paths.length, totalSlides: total, truncatedSlides: total > MAX_SLIDES };
  }

  static async open(ar: OfficeArchive, media: BlobUrlRegistry, dp?: DOMParser, sig?: AbortSignal): Promise<PptxDeckSession> {
    const pres = await ar.requireXml("ppt/presentation.xml", "未找到演示文稿内容，无法预览", dp, sig);
    const rels = await parseRelationships(ar, "ppt/presentation.xml", dp, sig);
    const paths = xKidsAt(pres.documentElement, "sldIdLst", "sldId").map((n) => relPath(rels, n)).filter((p): p is string => Boolean(p && ar.has(p)));
    if (!paths.length) throw new OfficePreviewError("invalid_format", "演示文稿中没有可预览的幻灯片");
    return new PptxDeckSession(ar, paths.slice(0, MAX_SLIDES), paths.length, media, dp);
  }

  async loadSlide(index: number, sig?: AbortSignal): Promise<SlideData> {
    const cached = this.cache.get(index);
    if (cached) return cached;
    const slidePath = this.paths[index];
    if (!slidePath) throw new OfficePreviewError("invalid_format", "请求的幻灯片不存在");
    const slideDoc = await this.ar.requireXml(slidePath, "幻灯片内容缺失，无法预览", this.dp, sig);
    const rels = await parseRelationships(this.ar, slidePath, this.dp, sig);
    const spTree = xPath(slideDoc.documentElement, "cSld", "spTree");
    const items: Item[] = [];
    const slideImages: ResolvedOfficeImage[] = [];
    const omittedBefore = this.media.omittedCount;
    let order = 0;
    const push = (role: Item["role"], block: Block, off: Pos, inh?: Pos) => items.push({ role, x: inh?.x ?? off.x, y: inh?.y ?? off.y, order: order++, block });
    const collect = async (box: Element, depth: number, inh?: Pos): Promise<void> => {
      if (depth > 8) return;
      for (const c of kids(box)) {
        const name = xmlLocalName(c);
        if (name === "grpSp") {
          const off = readOff(c, "grpSpPr", "xfrm");
          await collect(c, depth + 1, { x: inh?.x ?? off.x, y: inh?.y ?? off.y });
        } else if (name === "sp") {
          const ph = xPath(c, "nvSpPr", "nvPr", "ph");
          const phType = ph ? (xmlAttr(ph, "type") ?? "body") : undefined;
          const tx = !phType || !SKIP_PH.has(phType) ? xChild(c, "txBody") : undefined;
          if (!tx) continue;
          const role = phType === "title" || phType === "ctrTitle" ? "title" : phType === "subTitle" ? "subtitle" : "body";
          const lines = txLines(tx, role === "body" && phType === "body");
          if (lines.length) push(role, { kind: "text", lines }, readOff(c, "spPr", "xfrm"), inh);
        } else if (name === "pic") {
          const img = await resolveRelImage(this.ar, rels, this.media, xPath(c, "blipFill", "blip"), sig);
          if (!img) continue;
          slideImages.push(img);
          const cNvPr = xPath(c, "nvPicPr", "cNvPr") ?? c;
          push("body", { kind: "image", image: img, alt: xmlAttr(cNvPr, "descr") || xmlAttr(cNvPr, "name") || "幻灯片图片" }, readOff(c, "spPr", "xfrm"), inh);
        } else if (name === "graphicFrame") {
          const off = readOff(c, "xfrm");
          const gd = xPath(c, "graphic", "graphicData");
          const tbl = xPath(gd, "tbl");
          if (tbl) {
            const rows = extractTable(tbl);
            if (rows.length) push("body", { kind: "table", rows }, off, inh);
            continue;
          }
          const chart = xPath(gd, "chart");
          if (!chart) continue;
          const chartPath = relPath(rels, chart);
          const doc = chartPath ? await this.ar.readXmlOptional(chartPath, this.dp, sig) : undefined;
          const title = xDesc(doc?.documentElement, "title").map((t) => xText(t, "t").trim() || xText(t, "v").trim()).find(Boolean);
          push("body", { kind: "chart", ...(title ? { title } : {}) }, off, inh);
        }
      }
    };
    if (spTree) await collect(spTree, 0);

    let title: string | undefined;
    let subtitle: string | undefined;
    const bodyItems: Item[] = [];
    for (const item of items) {
      if (item.role === "title" && !title && item.block.kind === "text") title = item.block.lines.map((l) => l.text).join(" ");
      else if (item.role === "subtitle" && !subtitle && item.block.kind === "text") subtitle = item.block.lines.map((l) => l.text).join("\n");
      else bodyItems.push(item);
    }
    bodyItems.sort((a, b) => {
      if (a.y !== undefined && b.y !== undefined) {
        return Math.floor(a.y / 365_760) - Math.floor(b.y / 365_760) || (a.x ?? Number.MAX_SAFE_INTEGER) - (b.x ?? Number.MAX_SAFE_INTEGER) || a.order - b.order;
      }
      return a.y !== undefined ? -1 : b.y !== undefined ? 1 : a.order - b.order;
    });
    const notesPath = [...rels.values()].find((r) => !r.external && r.resolvedPath && /\/notesSlide$/i.test(r.type))?.resolvedPath;
    const notesDoc = notesPath ? await this.ar.readXmlOptional(notesPath, this.dp, sig) : undefined;
    const notes = xKidsAt(notesDoc?.documentElement, "cSld", "spTree", "sp")
      .filter((s) => !SKIP_PH.has(xAttrAt(s, "type", "nvSpPr", "nvPr", "ph") ?? ""))
      .flatMap((s) => paraTexts(xChild(s, "txBody"))).join("\n").trim() || undefined;
    const data: SlideData = {
      number: index + 1, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}),
      blocks: bodyItems.map((i) => i.block), ...(notes ? { notes } : {}),
      images: slideImages, omittedImages: Math.max(0, this.media.omittedCount - omittedBefore),
    };
    this.cache.set(index, data);
    return data;
  }
}

export default function PptxPreview({ asset, onPreviewImage }: { asset: ChatAttachment; onPreviewImage?: (image: PreviewableImage) => void }) {
  useI18n();
  const [page, setPage] = useState(1);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const { data: session, error, setError, retry } = useOfficeLoad(
    [asset.id],
    async (sig, reg) => {
      setPage(1);
      return PptxDeckSession.open(await fetchOfficeArchive(asset.id, sig), reg, undefined, sig);
    },
    { fallbackError: tr("演示文稿预览失败", "Unable to preview presentation"), withMedia: true },
  );
  const { data: slide, loading } = useOfficeLoad(
    [session, page],
    (sig) => session!.loadSlide(page - 1, sig),
    { enabled: Boolean(session), fallbackError: tr("幻灯片加载失败", "Unable to load slide"), onError: setError },
  );
  usePageScrollReset(container, page);
  const openLightbox = useOfficeLightbox(slide?.images, onPreviewImage);
  if (error) return <PreviewFeedback error={error.message} retryable={error.retryable} onRetry={retry} />;
  if (!session) return <PreviewFeedback loadingText={tr("正在加载幻灯片", "Loading presentation")} />;

  const total = session.meta.slideCount;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if ((e.key === "ArrowLeft" && page > 1) || (e.key === "ArrowRight" && page < total)) {
      e.preventDefault();
      const step = e.key === "ArrowLeft" ? -1 : 1;
      setPage((cur) => Math.max(1, Math.min(total, cur + step)));
    }
  };

  return (
    <div ref={setContainer} className="min-w-0 outline-none" role="region" aria-label={tr(`演示文稿第 ${page} 页`, `Slide ${page}`)} tabIndex={0} onKeyDown={onKeyDown}>
      <OfficePagerToolbar
        ariaLabel={tr("幻灯片翻页控制", "Slide navigation")}
        className="kulo-pptx-toolbar sticky top-0 z-[2] flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface p-2"
        controlsClassName="kulo-pptx-controls flex items-center gap-1" labelClassName="text-xs text-muted tabular-nums whitespace-nowrap"
        page={page} total={total} prevLabel={tr("上一页", "Previous slide")} nextLabel={tr("下一页", "Next slide")}
        pageLabel={tr(`第 ${page} 页 / 共 ${total} 页`, `Slide ${page} / ${total}`)} onPage={setPage}
        right={session.meta.truncatedSlides && (
          <span className="text-xs text-muted tabular-nums whitespace-nowrap">{tr(`仅预览前 ${total} 页`, `First ${total} slides`)}</span>
        )}
      />
      {loading || !slide ? <PreviewFeedback loadingText={tr("正在加载幻灯片", "Loading slide")} /> : (
        <article className="kulo-pptx-slide kulo-office-card mx-auto my-4 flex flex-col gap-4 rounded-xl border border-border bg-surface">
          {(slide.title || slide.subtitle) && (
            <header className="flex flex-col gap-1 border-b border-separator pb-3">
              {slide.title && <h3 className="m-0 break-words text-lg font-semibold text-foreground">{slide.title}</h3>}
              {slide.subtitle && <p className="m-0 whitespace-pre-wrap break-words text-sm text-muted">{slide.subtitle}</p>}
            </header>
          )}
          {!slide.title && !slide.subtitle && !slide.blocks.length ? (
            <p className="m-0 px-4 py-6 text-center text-sm text-muted">
              {tr("此页主要包含版式图形，可在默认应用查看完整效果。", "This slide contains visual layout graphics. Open in default app for full view.")}
            </p>
          ) : slide.blocks.map((block, i) => (
            block.kind === "text" ? (
              <div key={i} className="flex flex-col gap-2">
                {block.lines.map((l, j) => (
                  <p key={j} className="kulo-pptx-line m-0 flex items-start gap-2 whitespace-pre-wrap break-words text-sm text-foreground" data-level={l.level} style={l.level ? { paddingInlineStart: l.level * 16 } : undefined}>
                    {l.bullet && <span className="shrink-0 select-none text-muted" aria-hidden="true">•</span>}
                    <span>{l.text}</span>
                  </p>
                ))}
              </div>
            ) : block.kind === "table" ? (
              <OfficeTable key={i} rows={block.rows} isHeader={(_, rIdx) => rIdx === 0} renderCell={(c) => c.text} />
            ) : block.kind === "chart" ? (
              <div key={i} className="inline-flex items-center gap-2 self-start rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs text-muted">
                <KuloIcon name="chart" size={16} />
                <span>{block.title ? tr(`图表：${block.title}`, `Chart: ${block.title}`) : tr("图表（可在默认应用查看完整样式）", "Chart (open in default app for full view)")}</span>
              </div>
            ) : <OfficeImage key={i} image={block.image} alt={block.alt} onOpen={openLightbox} />
          ))}
          {slide.omittedImages > 0 && <OfficeNotice>{tr("部分图片超出预览体积预算已省略。", "Some images were omitted to stay within preview limits.")}</OfficeNotice>}
          {slide.notes && (
            <div className="border-t border-separator pt-3">
              <Disclosure>
                <Disclosure.Heading><Button slot="trigger" variant="ghost" size="sm"><span>{tr("演讲备注", "Speaker notes")}</span><Disclosure.Indicator /></Button></Disclosure.Heading>
                <Disclosure.Content><Disclosure.Body className="whitespace-pre-wrap break-words pt-2 text-sm text-muted">{slide.notes}</Disclosure.Body></Disclosure.Content>
              </Disclosure>
            </div>
          )}
        </article>
      )}
    </div>
  );
}
