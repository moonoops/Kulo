import { Fragment, useState, type ReactNode } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import type { PreviewableImage } from "./asset-preview";
import { DocumentPages } from "./document-pages";
import {
  BlobUrlRegistry, clampInt, fetchOfficeArchive, OfficeArchive, OfficePreviewError, parseRelationships,
  relPath, resolveRelImage, safeOfficeExternalUrl, xAttrAt, xChild, xDesc, xmlAttr,
  xmlEffectiveChildren as kids, xmlLocalName, xPath, xRel, xText, type ResolvedOfficeImage,
} from "./office-archive";
import { OfficeImage, OfficeNotice, OfficeTable, PreviewFeedback, useOfficeLightbox, useOfficeLoad } from "./office-preview-shell";
import "./chat-ui.css";

export const MAX_DOCX_BLOCKS = 1_500;
const MONO_RE = /(?:consolas|courier|menlo|monaco|sf mono|fira code|jetbrains|monospace)/i;
const SKIP_TEXT = new Set(["del", "delText", "instrText", "moveFrom"]);
const SKIP_INLINE = new Set(["pPr", "del", "moveFrom", "bookmarkStart", "bookmarkEnd", "proofErr"]);
type Role = "title" | "subtitle" | "h1" | "h2" | "h3" | "body";
type DocxInlineRun =
  | { kind: "text"; text: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; code?: boolean; highlight?: boolean; vertAlign?: "superscript" | "subscript"; href?: string }
  | { kind: "break"; page?: boolean }
  | { kind: "image"; image: ResolvedOfficeImage; alt: string };
interface DocxParagraphBlock {
  kind: "paragraph"; role: Role; align?: "center" | "right";
  list?: { ordered: boolean; level: number; ordinal?: number }; shaded?: boolean; runs: DocxInlineRun[];
}
type Cell = { paragraphs: DocxParagraphBlock[]; rowSpan: number; colSpan: number; isHeader: boolean; shaded?: boolean };
type Block = DocxParagraphBlock | { kind: "table"; rows: (Cell | null)[][] };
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
    const pPr = xChild(el, "pPr");
    const rPr = xChild(el, "rPr");
    const outline = clampInt(xAttrAt(pPr, "val", "outlineLvl"), -1, 0);
    const ilvl = clampInt(xAttrAt(pPr, "val", "numPr", "ilvl"), -1, 0);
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
  const out = new Map<string, Map<number, boolean>>(), abs = new Map<string, Map<number, boolean>>();
  for (const el of kids(doc?.documentElement, "abstractNum")) {
    const id = xmlAttr(el, "abstractNumId");
    if (!id) continue;
    const lvls = new Map<number, boolean>();
    for (const lvl of kids(el, "lvl")) {
      const i = clampInt(xmlAttr(lvl, "ilvl"), -1, 0), fmt = (xAttrAt(lvl, "val", "numFmt") ?? "").toLowerCase();
      if (i >= 0) lvls.set(i, fmt !== "" && fmt !== "bullet" && fmt !== "none");
    }
    abs.set(id, lvls);
  }
  for (const num of kids(doc?.documentElement, "num")) {
    const id = xmlAttr(num, "numId"), lvls = abs.get(xAttrAt(num, "val", "abstractNumId") ?? "");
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
  const styles = parseStyles(stylesDoc), numbering = parseNumbering(numDoc), images: ResolvedOfficeImage[] = [];
  const counters = new Map<string, number>(), omittedBefore = media.omittedCount;
  const parseRun = async (runEl: Element, inh: { bold?: boolean; italic?: boolean; href?: string }) => {
    const rPr = xChild(runEl, "rPr"), hl = xAttrAt(rPr, "val", "highlight")?.toLowerCase(), va = xAttrAt(rPr, "val", "vertAlign")?.toLowerCase();
    const f = xPath(rPr, "rFonts"), font = xmlAttr(f, "ascii") || xmlAttr(f, "hAnsi") || xmlAttr(f, "cs") || "";
    const props: Omit<Extract<DocxInlineRun, { kind: "text" }>, "kind" | "text"> = {
      ...(toggleOn(xPath(rPr, "b")) ?? inh.bold ? { bold: true } : {}),
      ...(toggleOn(xPath(rPr, "i")) ?? inh.italic ? { italic: true } : {}),
      ...(toggleOn(xPath(rPr, "u")) ? { underline: true } : {}),
      ...(rPr && (toggleOn(xPath(rPr, "strike")) || toggleOn(xPath(rPr, "dstrike"))) ? { strike: true } : {}),
      ...(font && MONO_RE.test(font) ? { code: true } : {}),
      ...((hl && hl !== "none") || isShaded(xPath(rPr, "shd")) ? { highlight: true } : {}),
      ...(va === "superscript" || va === "subscript" ? { vertAlign: va } : {}),
      ...(inh.href ? { href: inh.href } : {}),
    };
    const runs: DocxInlineRun[] = [];
    let canMerge = false;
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
        runs.push({ kind: "break", page: xmlAttr(c, "type")?.toLowerCase() === "page" });
        canMerge = false;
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
    return runs;
  };

  const parseParagraph = async (pEl: Element, inTable = false) => {
    const pPr = xChild(pEl, "pPr");
    const styleId = xAttrAt(pPr, "val", "pStyle");
    const style = styleId ? styles.get(styleId) : undefined;
    const outline = clampInt(xAttrAt(pPr, "val", "outlineLvl"), -1, 0, 8);
    const role: Role = style?.role && style.role !== "body" ? style.role : outline >= 0 ? headingOf(outline) : (styleId ? roleFromMeta(styleId) : undefined) ?? "body";
    const align = readAlign(pPr) ?? style?.align;
    const shaded = isShaded(xPath(pPr, "shd"));
    const numId = xAttrAt(pPr, "val", "numPr", "numId") ?? style?.numId;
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
    const walk = async (box: Element, href?: string): Promise<void> => {
      for (const c of kids(box)) {
        const name = xmlLocalName(c);
        if (SKIP_INLINE.has(name)) continue;
        if (name === "r") {
          runs.push(...await parseRun(c, { bold: style?.bold, italic: style?.italic, href }));
        } else if (name === "hyperlink") {
          const rel = rels.get(xRel(c, "id") ?? "");
          await walk(c, (rel?.external ? safeOfficeExternalUrl(rel.target) : undefined) ?? href);
        } else if (name === "ins" || name === "smartTag" || name === "fldSimple") await walk(c, href);
        else if (name === "sdt" && xChild(c, "sdtContent")) await walk(xChild(c, "sdtContent")!, href);
      }
    };
    await walk(pEl);
    return { kind: "paragraph" as const, role, ...(align ? { align } : {}), ...(list ? { list } : {}), ...(shaded ? { shaded: true } : {}), runs };
  };

  const hasContent = (runs: DocxInlineRun[]) => runs.some((r) => r.kind === "image" || (r.kind === "text" && r.text.trim()));

  const parseTable = async (tblEl: Element) => {
    const rows: (Cell | null)[][] = [];
    const activeV = new Map<number, Cell>();
    for (const tr of kids(tblEl, "tr")) {
      const isHeader = Boolean(xPath(tr, "trPr", "tblHeader"));
      const row: (Cell | null)[] = [];
      let col = 0;
      for (const tc of kids(tr, "tc")) {
        const tcPr = xChild(tc, "tcPr");
        const colSpan = clampInt(xAttrAt(tcPr, "val", "gridSpan"), 1, 2, 50);
        const vEl = xPath(tcPr, "vMerge");
        const vVal = xmlAttr(vEl, "val")?.toLowerCase();
        if (vEl && vVal !== "restart") {
          const master = activeV.get(col);
          if (master) master.rowSpan++;
          row.push(null);
        } else {
          const paragraphs: DocxParagraphBlock[] = [];
          for (const p of kids(tc, "p")) {
            const parsed = await parseParagraph(p, true);
            if (hasContent(parsed.runs)) paragraphs.push(parsed);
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
  const pageStarts = [0];
  let truncatedBlocks = false;
  const newPage = () => { if (blocks.length > pageStarts.at(-1)!) pageStarts.push(blocks.length); };
  const push = (block: Block) => {
    if (blocks.length === MAX_DOCX_BLOCKS) truncatedBlocks = true;
    else blocks.push(block);
  };
  const walkBody = async (box: Element): Promise<void> => {
    for (const c of kids(box)) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncatedBlocks = true;
        return;
      }
      const name = xmlLocalName(c);
      if (name === "p") {
        const parsed = await parseParagraph(c, false);
        if (toggleOn(xPath(c, "pPr", "pageBreakBefore"))) newPage();
        // Hard breaks can occur mid-run. Don't promote soft wrapping or table breaks to pages.
        let fragment: DocxInlineRun[] = [];
        const flush = () => {
          if (hasContent(fragment)) {
            push({ ...parsed, runs: fragment });
            delete parsed.list;
          }
          fragment = [];
        };
        for (const run of parsed.runs) {
          if (run.kind === "break" && run.page) {
            flush();
            newPage();
          } else fragment.push(run);
        }
        flush();
      } else if (name === "tbl") {
        const tbl = await parseTable(c);
        if (tbl) push(tbl);
      } else if (name === "sdt" && xChild(c, "sdtContent")) await walkBody(xChild(c, "sdtContent")!);
    }
  };
  await walkBody(body);
  if (pageStarts.length > 1 && pageStarts.at(-1) === blocks.length) pageStarts.pop();

  const readSec = async (tag: string) => {
    const path = relPath(rels, xPath(body, "sectPr", tag));
    const doc = path ? await ar.readXml(path, dp, sig) : undefined;
    const text = xDesc(doc?.documentElement, "p", SKIP_TEXT).map((p) => xText(p, "t", SKIP_TEXT).trim()).filter(Boolean).join(" · ").trim();
    return text ? text.slice(0, 240) : undefined;
  };
  const [headerText, footerText] = await Promise.all([readSec("headerReference"), readSec("footerReference")]);
  return { ...(headerText ? { headerText } : {}), ...(footerText ? { footerText } : {}), blocks, pageStarts, truncatedBlocks, images, omittedImages: Math.max(0, media.omittedCount - omittedBefore) };
}

function renderRun(run: DocxInlineRun, key: number, openLightbox?: (i: ResolvedOfficeImage) => void): ReactNode {
  if (run.kind === "break") return <br key={key} />;
  if (run.kind === "image") return <OfficeImage key={key} image={run.image} alt={run.alt} onOpen={openLightbox} />;
  let node: ReactNode = run.text;
  if (run.code) node = <code className="rounded bg-surface-secondary px-1 font-mono">{node}</code>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.italic) node = <em>{node}</em>;
  if (run.underline) node = <u>{node}</u>;
  if (run.strike) node = <del>{node}</del>;
  if (run.vertAlign === "superscript") node = <sup>{node}</sup>;
  else if (run.vertAlign === "subscript") node = <sub>{node}</sub>;
  if (run.highlight) node = <mark className="rounded bg-surface-secondary px-0.5 text-foreground">{node}</mark>;
  if (run.href) node = <a className="kulo-chat-prose-link" href={run.href} target="_blank" rel="noopener noreferrer">{node}</a>;
  return <Fragment key={key}>{node}</Fragment>;
}

function renderParagraph(b: DocxParagraphBlock, key: number, openLightbox?: (i: ResolvedOfficeImage) => void): ReactNode {
  const cls = [
    "kulo-docx-p",
    b.shaded && "rounded-lg border-s-[3px] border-border bg-surface-secondary px-3 py-2",
    b.list && "min-w-0 flex-1",
  ].filter(Boolean).join(" ");
  const p = <p className={cls} data-role={b.role} data-align={b.align}>{b.runs.map((r, i) => renderRun(r, i, openLightbox))}</p>;
  if (!b.list) return <Fragment key={key}>{p}</Fragment>;
  return (
    <div key={key} className="kulo-docx-list-row flex items-start gap-2" data-level={b.list.level} style={b.list.level ? { paddingInlineStart: b.list.level * 16 } : undefined}>
      <span className="min-w-4 shrink-0 select-none text-muted tabular-nums" aria-hidden="true">{b.list.ordered ? `${b.list.ordinal ?? 1}.` : "•"}</span>
      {p}
    </div>
  );
}

export default function DocxPreview({ asset, onPreviewImage }: { asset: ChatAttachment; onPreviewImage?: (image: PreviewableImage) => void }) {
  useI18n();
  const [page, setPage] = useState(1);
  const { data: doc, error, retry } = useOfficeLoad(
    [asset.id],
    async (sig, reg) => parseDocxArchive(await fetchOfficeArchive(asset.id, sig), reg, undefined, sig),
    { fallbackError: tr("文档预览失败", "Unable to preview document"), withMedia: true },
  );
  const openLightbox = useOfficeLightbox(doc?.images, onPreviewImage);
  if (error) return <PreviewFeedback error={error.message} retryable={error.retryable} onRetry={retry} />;
  if (!doc) return <PreviewFeedback loadingText={tr("正在加载文档", "Loading document")} />;

  const blocks = doc.blocks.slice(doc.pageStarts[page - 1], doc.pageStarts[page]);
  const paper = (
    <article className="kulo-docx-paper kulo-office-card mx-auto flex flex-col gap-3 bg-surface" aria-label={asset.name}>
      {doc.headerText && <p className="m-0 break-words border-b border-separator pb-2 text-xs text-muted">{doc.headerText}</p>}
      {!blocks.length ? (
        <p className="m-0 px-4 py-6 text-center text-sm text-muted">{tr("空文档", "Empty document")}</p>
      ) : blocks.map((block, i) => (
        block.kind === "paragraph" ? renderParagraph(block, i, openLightbox)
          : (
            <OfficeTable
              key={i} rows={block.rows} isHeader={(c) => c.isHeader} isShaded={(c) => Boolean(c.shaded)}
              renderCell={(c) => c.paragraphs.map((p, j) => renderParagraph(p, j, openLightbox))}
            />
          )
      ))}
      {doc.omittedImages > 0 && <OfficeNotice>{tr("部分图片超出预览体积预算已省略。", "Some images were omitted to stay within preview limits.")}</OfficeNotice>}
      {doc.truncatedBlocks && page === doc.pageStarts.length && (
        <OfficeNotice>{tr(`仅预览前 ${MAX_DOCX_BLOCKS} 个内容块，可打开原文件查看全文。`, `Showing the first ${MAX_DOCX_BLOCKS} blocks. Open the original for the full document.`)}</OfficeNotice>
      )}
      {doc.footerText && <p className="m-0 break-words border-t border-separator pt-2 text-xs text-muted">{doc.footerText}</p>}
    </article>
  );
  if (doc.pageStarts.length === 1) return <div className="kulo-docx-preview">{paper}</div>;
  return (
    <DocumentPages kind="docx" label={tr(`文档第 ${page} 页`, `Document page ${page}`)} page={page} total={doc.pageStarts.length} onPage={setPage}>
      {paper}
    </DocumentPages>
  );
}
