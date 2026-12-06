import {
  BlobUrlRegistry, clampInt, isXmlTrue, OfficeArchive, OfficePreviewError, parseRelationships, relPath,
  resolveRelImage, xAttrAt, xChild, xDesc, xKidsAt, xmlAttr, xmlEffectiveChildren as kids, xmlLocalName,
  xPath, xText, type ResolvedOfficeImage,
} from "./office-archive";

const MAX_SLIDES = 200;
const SKIP_PH = new Set(["sldNum", "dt", "ftr", "hdr"]);
type TextLine = { text: string; level: number; bullet: boolean };
type TableCell = { text: string; rowSpan: number; colSpan: number };
type Block = { kind: "text"; lines: TextLine[] } | { kind: "table"; rows: (TableCell | null)[][] } | { kind: "image"; image: ResolvedOfficeImage; alt: string } | { kind: "chart"; title?: string };
type SlideData = { number: number; title?: string; subtitle?: string; blocks: Block[]; notes?: string; images: ResolvedOfficeImage[]; omittedImages: number };
type Pos = { x?: number; y?: number };
type Item = Pos & { role: "title" | "subtitle" | "body"; order: number; block: Block };

const readOff = (el: Element, ...path: string[]): Pos => {
  const off = xPath(el, ...path, "off");
  const [x, y] = off ? [Number(xmlAttr(off, "x")), Number(xmlAttr(off, "y"))] : [NaN, NaN];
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
    return [{ text, level: clampInt(xmlAttr(pPr, "lvl"), 0, 1, 4), bullet: !xPath(pPr, "buNone") && (Boolean(xPath(pPr, "buChar") || xPath(pPr, "buAutoNum")) || isBodyPh) }];
  });
const extractTable = (tblEl: Element): (TableCell | null)[][] =>
  kids(tblEl, "tr").map((tr) =>
    kids(tr, "tc").map((tc): TableCell | null =>
      isXmlTrue(xmlAttr(tc, "hMerge")) || isXmlTrue(xmlAttr(tc, "vMerge"))
        ? null
        : { text: paraTexts(xChild(tc, "txBody")).join("\n"), rowSpan: clampInt(xmlAttr(tc, "rowSpan"), 1, 2), colSpan: clampInt(xmlAttr(tc, "gridSpan"), 1, 2) },
    ),
  ).filter((r) => r.length > 0);

export class PptxDeckSession {
  readonly meta: { slideCount: number; totalSlides: number; truncatedSlides: boolean };
  private readonly cache = new Map<number, SlideData>();
  private constructor(private readonly ar: OfficeArchive, private readonly paths: string[], total: number, private readonly media: BlobUrlRegistry, private readonly dp?: DOMParser) {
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
    const [items, slideImages] = [[] as Item[], [] as ResolvedOfficeImage[]];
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
          const [off, gd] = [readOff(c, "xfrm"), xPath(c, "graphic", "graphicData")];
          const tbl = xPath(gd, "tbl");
          if (tbl) {
            const rows = extractTable(tbl);
            if (rows.length) push("body", { kind: "table", rows }, off, inh);
            continue;
          }
          const chart = xPath(gd, "chart");
          if (!chart) continue;
          let title: string | undefined;
          const chartPath = relPath(rels, chart);
          if (chartPath) {
            try {
              const doc = await this.ar.readXml(chartPath, this.dp, sig);
              title = xDesc(doc?.documentElement, "title").map((t) => xText(t, "t").trim() || xText(t, "v").trim()).find(Boolean);
            } catch { /* non-critical */ }
          }
          push("body", { kind: "chart", ...(title ? { title } : {}) }, off, inh);
        }
      }
    };
    if (spTree) await collect(spTree, 0);

    let [title, subtitle] = [undefined as string | undefined, undefined as string | undefined];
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
    let notes: string | undefined;
    if (notesPath) {
      try {
        const doc = await this.ar.readXml(notesPath, this.dp, sig);
        notes = xKidsAt(doc?.documentElement, "cSld", "spTree", "sp")
          .filter((s) => !SKIP_PH.has(xAttrAt(s, "type", "nvSpPr", "nvPr", "ph") ?? ""))
          .flatMap((s) => paraTexts(xChild(s, "txBody"))).join("\n").trim() || undefined;
      } catch { /* non-critical */ }
    }
    const data: SlideData = {
      number: index + 1, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}),
      blocks: bodyItems.map((i) => i.block), ...(notes ? { notes } : {}),
      images: slideImages, omittedImages: Math.max(0, this.media.omittedCount - omittedBefore),
    };
    this.cache.set(index, data);
    return data;
  }
}
