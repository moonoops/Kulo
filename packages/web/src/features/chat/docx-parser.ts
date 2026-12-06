import {
  BlobUrlRegistry, clampInt, OfficeArchive, OfficePreviewError, parseRelationships, relPath, resolveRelImage,
  safeOfficeExternalUrl, xAttrAt, xChild, xDesc, xmlAttr, xmlEffectiveChildren as kids, xmlLocalName,
  xPath, xRel, xText, type ResolvedOfficeImage,
} from "./office-archive";

export const MAX_DOCX_BLOCKS = 1_500;
const MONO_RE = /(?:consolas|courier|menlo|monaco|sf mono|fira code|jetbrains|monospace)/i;
const SKIP_TEXT = new Set(["del", "delText", "instrText", "moveFrom"]);
const SKIP_INLINE = new Set(["pPr", "del", "moveFrom", "bookmarkStart", "bookmarkEnd", "proofErr"]);
type Role = "title" | "subtitle" | "h1" | "h2" | "h3" | "body";
export type DocxInlineRun =
  | { kind: "text"; text: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; code?: boolean; highlight?: boolean; vertAlign?: "superscript" | "subscript"; href?: string }
  | { kind: "break" }
  | { kind: "image"; image: ResolvedOfficeImage; alt: string };
export interface DocxParagraphBlock {
  kind: "paragraph"; role: Role; align?: "center" | "right";
  list?: { ordered: boolean; level: number; ordinal?: number }; shaded?: boolean; runs: DocxInlineRun[];
}
type Cell = { paragraphs: DocxParagraphBlock[]; rowSpan: number; colSpan: number; isHeader: boolean; shaded?: boolean };
type Block = DocxParagraphBlock | { kind: "table"; rows: (Cell | null)[][] } | { kind: "page-break" };
type Style = { role: Role; align?: "center" | "right"; bold?: boolean; italic?: boolean; numId?: string; ilvl?: number };

const toggleOn = (el?: Element) => (el ? !["0", "false", "none"].includes(xmlAttr(el, "val")?.toLowerCase() ?? "") : undefined);
const headingOf = (n: number): Role => (n <= 0 ? "h1" : n === 1 ? "h2" : "h3");
const readAlign = (pPr?: Element): "center" | "right" | undefined => {
  const v = xAttrAt(pPr, "val", "jc")?.toLowerCase();
  return v === "center" ? "center" : v === "right" || v === "end" ? "right" : undefined;
};
const isShaded = (shd?: Element) => {
  const f = xmlAttr(shd, "fill")?.trim().toLowerCase();
  return Boolean(f && !["auto", "ffffff", "clear", "nil"].includes(f) && /^[0-9a-f]{6}$/.test(f));
};

function roleFromMeta(id: string, name?: string, outline?: number): Role | undefined {
  for (const s of [name ?? "", id].map((v) => v.trim()).filter(Boolean)) {
    if (/^title$/i.test(s) || s === "标题") return "title";
    if (/^subtitle$/i.test(s) || s === "副标题") return "subtitle";
    const m = /^(?:heading|标题)\s*([1-6])$/i.exec(s);
    if (m) return headingOf(Number(m[1]) - 1);
  }
  return outline !== undefined && outline >= 0 && outline <= 8 ? headingOf(outline) : undefined;
}

function parseStyles(doc?: Document): Map<string, Style> {
  const raw = new Map<string, Omit<Style, "role"> & { id: string; name?: string; basedOn?: string; outline?: number }>();
  for (const el of kids(doc?.documentElement, "style")) {
    const id = xmlAttr(el, "styleId");
    if (!id) continue;
    const [pPr, rPr] = [xChild(el, "pPr"), xChild(el, "rPr")];
    const [outline, ilvl] = [clampInt(xAttrAt(pPr, "val", "outlineLvl"), -1, 0), clampInt(xAttrAt(pPr, "val", "numPr", "ilvl"), -1, 0)];
    raw.set(id, {
      id, name: xAttrAt(el, "val", "name"), basedOn: xAttrAt(el, "val", "basedOn"), outline: outline >= 0 ? outline : undefined,
      align: readAlign(pPr), bold: toggleOn(xPath(rPr, "b")), italic: toggleOn(xPath(rPr, "i")), numId: xAttrAt(pPr, "val", "numPr", "numId"), ilvl: ilvl >= 0 ? ilvl : undefined,
    });
  }
  const out = new Map<string, Style>();
  const resolve = (id: string, depth: number, seen: Set<string>): Style => {
    const hit = out.get(id);
    if (hit) return hit;
    const r = raw.get(id);
    if (!r || depth >= 16 || seen.has(id)) return { role: "body" };
    seen.add(id);
    const p = r.basedOn ? resolve(r.basedOn, depth + 1, seen) : undefined;
    seen.delete(id);
    const st: Style = {
      role: roleFromMeta(r.id, r.name, r.outline) ?? p?.role ?? "body",
      align: r.align ?? p?.align, bold: r.bold ?? p?.bold, italic: r.italic ?? p?.italic, numId: r.numId ?? p?.numId, ilvl: r.ilvl ?? p?.ilvl,
    };
    out.set(id, st);
    return st;
  };
  for (const id of raw.keys()) resolve(id, 0, new Set());
  return out;
}

function parseNumbering(doc?: Document): Map<string, Map<number, boolean>> {
  const [out, abs] = [new Map<string, Map<number, boolean>>(), new Map<string, Map<number, boolean>>()];
  for (const el of kids(doc?.documentElement, "abstractNum")) {
    const id = xmlAttr(el, "abstractNumId");
    if (!id) continue;
    const lvls = new Map<number, boolean>();
    for (const lvl of kids(el, "lvl")) {
      const [i, fmt] = [clampInt(xmlAttr(lvl, "ilvl"), -1, 0), (xAttrAt(lvl, "val", "numFmt") ?? "").toLowerCase()];
      if (i >= 0) lvls.set(i, fmt !== "" && fmt !== "bullet" && fmt !== "none");
    }
    abs.set(id, lvls);
  }
  for (const num of kids(doc?.documentElement, "num")) {
    const [id, lvls] = [xmlAttr(num, "numId"), abs.get(xAttrAt(num, "val", "abstractNumId") ?? "")];
    if (id && lvls) out.set(id, lvls);
  }
  return out;
}

export async function parseDocxArchive(ar: OfficeArchive, media: BlobUrlRegistry, dp?: DOMParser, sig?: AbortSignal) {
  const docXml = await ar.requireXml("word/document.xml", "未找到 Word 文档正文内容，无法预览", dp, sig);
  const body = xChild(docXml.documentElement, "body");
  if (!body) throw new OfficePreviewError("invalid_format", "Word 文档结构不完整，无法预览");
  const [rels, stylesDoc, numDoc] = await Promise.all([
    parseRelationships(ar, "word/document.xml", dp, sig), ar.readXml("word/styles.xml", dp, sig), ar.readXml("word/numbering.xml", dp, sig),
  ]);
  const [styles, numbering, images, counters] = [parseStyles(stylesDoc), parseNumbering(numDoc), [] as ResolvedOfficeImage[], new Map<string, number>()];
  const omittedBefore = media.omittedCount;

  const parseRun = async (runEl: Element, inh: { bold?: boolean; italic?: boolean; href?: string }) => {
    const rPr = xChild(runEl, "rPr");
    const [hl, va, f] = [xAttrAt(rPr, "val", "highlight")?.toLowerCase(), xAttrAt(rPr, "val", "vertAlign")?.toLowerCase(), xPath(rPr, "rFonts")];
    const font = xmlAttr(f, "ascii") || xmlAttr(f, "hAnsi") || xmlAttr(f, "cs") || "";
    const props: Omit<Extract<DocxInlineRun, { kind: "text" }>, "kind" | "text"> = {
      ...(toggleOn(xPath(rPr, "b")) ?? inh.bold ? { bold: true } : {}), ...(toggleOn(xPath(rPr, "i")) ?? inh.italic ? { italic: true } : {}),
      ...(toggleOn(xPath(rPr, "u")) ? { underline: true } : {}), ...(rPr && (toggleOn(xPath(rPr, "strike")) || toggleOn(xPath(rPr, "dstrike"))) ? { strike: true } : {}),
      ...(font && MONO_RE.test(font) ? { code: true } : {}), ...((hl && hl !== "none") || isShaded(xPath(rPr, "shd")) ? { highlight: true } : {}),
      ...(va === "superscript" || va === "subscript" ? { vertAlign: va } : {}), ...(inh.href ? { href: inh.href } : {}),
    };
    const runs: DocxInlineRun[] = [];
    let [canMerge, hasPageBreak] = [false, false];
    const pushText = (text: string) => {
      if (!text) return;
      const last = runs.at(-1);
      if (canMerge && last?.kind === "text") last.text += text;
      else {
        runs.push({ kind: "text", text, ...props });
        canMerge = true;
      }
    };
    for (const c of kids(runEl)) {
      const name = xmlLocalName(c);
      if (name === "t" || name === "tab") pushText(name === "tab" ? "    " : (c.textContent ?? ""));
      else if (name === "br" || name === "cr") {
        if (xmlAttr(c, "type")?.toLowerCase() === "page") hasPageBreak = true;
        else {
          runs.push({ kind: "break" });
          canMerge = false;
        }
      } else if (name === "drawing" || name === "pict") {
        const docPr = xDesc(c, "docPr")[0];
        for (const blip of xDesc(c, "blip")) {
          const img = await resolveRelImage(ar, rels, media, blip, sig);
          if (!img) continue;
          images.push(img);
          runs.push({ kind: "image", image: img, alt: xmlAttr(docPr, "descr") || xmlAttr(docPr, "name") || img.name });
          canMerge = false;
        }
      }
    }
    return { runs, hasPageBreak };
  };

  const parseParagraph = async (pEl: Element, inTable = false) => {
    const pPr = xChild(pEl, "pPr");
    const styleId = xAttrAt(pPr, "val", "pStyle");
    const [style, outline] = [styleId ? styles.get(styleId) : undefined, clampInt(xAttrAt(pPr, "val", "outlineLvl"), -1, 0, 8)];
    const role: Role = style?.role && style.role !== "body" ? style.role : outline >= 0 ? headingOf(outline) : (styleId ? roleFromMeta(styleId) : undefined) ?? "body";
    const [align, shaded, numId] = [readAlign(pPr) ?? style?.align, isShaded(xPath(pPr, "shd")), xAttrAt(pPr, "val", "numPr", "numId") ?? style?.numId];
    let list: DocxParagraphBlock["list"];
    if (numId && numId !== "0") {
      const level = clampInt(xAttrAt(pPr, "val", "numPr", "ilvl"), style?.ilvl ?? 0, 0, 4);
      const ordered = numbering.get(numId)?.get(level) ?? false;
      let ordinal: number | undefined;
      if (ordered) {
        ordinal = (counters.get(`${numId}:${level}`) ?? 0) + 1;
        counters.set(`${numId}:${level}`, ordinal);
        for (let d = level + 1; d <= 4; d++) counters.delete(`${numId}:${d}`);
      }
      list = { ordered, level, ...(ordinal !== undefined ? { ordinal } : {}) };
    } else if (!inTable && role !== "body") counters.clear();
    const runs: DocxInlineRun[] = [];
    let hasPageBreak = false;
    const walk = async (box: Element, href?: string): Promise<void> => {
      for (const c of kids(box)) {
        const name = xmlLocalName(c);
        if (SKIP_INLINE.has(name)) continue;
        if (name === "r") {
          const parsed = await parseRun(c, { bold: style?.bold, italic: style?.italic, href });
          if (parsed.hasPageBreak) hasPageBreak = true;
          runs.push(...parsed.runs);
        } else if (name === "hyperlink") {
          const rel = rels.get(xRel(c, "id") ?? "");
          await walk(c, (rel?.external ? safeOfficeExternalUrl(rel.target) : undefined) ?? href);
        } else if (name === "ins" || name === "smartTag" || name === "fldSimple") await walk(c, href);
        else if (name === "sdt" && xChild(c, "sdtContent")) await walk(xChild(c, "sdtContent")!, href);
      }
    };
    await walk(pEl);
    if (!runs.some((r) => r.kind === "image" || (r.kind === "text" && r.text.trim().length > 0))) return { paragraph: undefined, hasPageBreak };
    return { paragraph: { kind: "paragraph" as const, role, ...(align ? { align } : {}), ...(list ? { list } : {}), ...(shaded ? { shaded: true } : {}), runs }, hasPageBreak };
  };

  const parseTable = async (tblEl: Element) => {
    const [rows, activeV] = [[] as (Cell | null)[][], new Map<number, Cell>()];
    for (const tr of kids(tblEl, "tr")) {
      const [isHeader, row] = [Boolean(xPath(tr, "trPr", "tblHeader")), [] as (Cell | null)[]];
      let col = 0;
      for (const tc of kids(tr, "tc")) {
        const tcPr = xChild(tc, "tcPr");
        const [colSpan, vEl] = [clampInt(xAttrAt(tcPr, "val", "gridSpan"), 1, 2, 50), xPath(tcPr, "vMerge")];
        const vVal = xmlAttr(vEl, "val")?.toLowerCase();
        if (vEl && vVal !== "restart") {
          const master = activeV.get(col);
          if (master) master.rowSpan++;
          row.push(null);
        } else {
          const paragraphs: DocxParagraphBlock[] = [];
          for (const p of kids(tc, "p")) {
            const parsed = await parseParagraph(p, true);
            if (parsed.paragraph) paragraphs.push(parsed.paragraph);
          }
          const cell: Cell = { paragraphs, rowSpan: 1, colSpan, isHeader, ...(isShaded(xPath(tcPr, "shd")) ? { shaded: true } : {}) };
          if (vVal === "restart") activeV.set(col, cell);
          else activeV.delete(col);
          row.push(cell);
        }
        col += colSpan;
      }
      if (row.length) rows.push(row);
    }
    return rows.length ? { kind: "table" as const, rows } : undefined;
  };

  const blocks: Block[] = [];
  let truncatedBlocks = false;
  const walkBody = async (box: Element): Promise<void> => {
    for (const c of kids(box)) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncatedBlocks = true;
        return;
      }
      const name = xmlLocalName(c);
      if (name === "p") {
        const parsed = await parseParagraph(c, false);
        if (parsed.paragraph) blocks.push(parsed.paragraph);
        if (parsed.hasPageBreak && blocks.length > 0 && blocks.length < MAX_DOCX_BLOCKS) blocks.push({ kind: "page-break" });
      } else if (name === "tbl") {
        const tbl = await parseTable(c);
        if (tbl) blocks.push(tbl);
      } else if (name === "sdt" && xChild(c, "sdtContent")) await walkBody(xChild(c, "sdtContent")!);
    }
  };
  await walkBody(body);

  const readSec = async (tag: string) => {
    const path = relPath(rels, xPath(body, "sectPr", tag));
    const doc = path ? await ar.readXml(path, dp, sig) : undefined;
    const text = xDesc(doc?.documentElement, "p", SKIP_TEXT).map((p) => xText(p, "t", SKIP_TEXT).trim()).filter(Boolean).join(" · ").trim();
    return text ? text.slice(0, 240) : undefined;
  };
  const [headerText, footerText] = await Promise.all([readSec("headerReference"), readSec("footerReference")]);
  return { ...(headerText ? { headerText } : {}), ...(footerText ? { footerText } : {}), blocks, truncatedBlocks, images, omittedImages: Math.max(0, media.omittedCount - omittedBefore) };
}
