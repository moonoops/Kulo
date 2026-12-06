import { createRequire } from "node:module";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BlobUrlRegistry, detectSafeRasterMime, MAX_ENTRY_UNCOMPRESSED_BYTES, OfficeArchive, OfficePreviewError,
  parseOfficeXml, parseRelationships, resolveOpcTarget, safeOfficeExternalUrl, xmlAttr, xmlEffectiveChildren, xmlLocalName,
} from "../src/features/chat/office-archive";
import { MAX_DOCX_BLOCKS, parseDocxArchive } from "../src/features/chat/docx-preview";
import { columnIndexToLabel, formatExcelDate, isExcelDateFormat, MAX_XLSX_COLS, MAX_XLSX_ROWS, XlsxWorkbookSession } from "../src/features/chat/xlsx-preview";
import { PptxDeckSession } from "../src/features/chat/pptx-preview";

const dom = new (createRequire(new URL("../../hub/package.json", import.meta.url))("linkedom") as {
  DOMParser: new () => DOMParser;
}).DOMParser();
const enc = new TextEncoder();
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64"));
const rels = (...rows: [string, string, string, string?][]) =>
  `<Relationships>${rows.map(([i, t, g, m]) => `<Relationship Id="${i}" Type="u/${t}" Target="${g}"${m ? ` TargetMode="${m}"` : ""}/>`).join("")}</Relationships>`;
const wr = (t: string) => `<r><t>${t}</t></r>`;
const wp = (b: string, p = "") => `<p>${p ? `<pPr>${p}</pPr>` : ""}${b}</p>`;
const ap = (...ts: string[]) => `<txBody>${ts.map((t) => wp(wr(t))).join("")}</txBody>`;
const sp = (b: string, ph = "", y?: number, x = 1e5) => {
  const nv = `<nvSpPr><nvPr>${ph ? `<ph type="${ph}"/>` : ""}</nvPr></nvSpPr>`;
  const pr = y !== undefined ? `<spPr><xfrm><off x="${x}" y="${y}"/></xfrm></spPr>` : "";
  return `<sp>${nv}${pr}${b}</sp>`;
};
const gf = (y: number, inner: string) =>
  `<graphicFrame><xfrm><off x="100000" y="${y}"/></xfrm><graphic><graphicData>${inner}</graphicData></graphic></graphicFrame>`;
const sld = (b: string) => `<sld><cSld><spTree>${b}</spTree></cSld></sld>`;
const cell = (r: string, b: string, a = "") => `<c r="${r}"${a ? ` ${a}` : ""}>${b}</c>`;

type ZipEntry = [string, string | Uint8Array, { m?: 0 | 8; fl?: number; decl?: number; dd?: boolean }?];
function put(len: number, u32: [number, number][], u16: [number, number][], tail?: Uint8Array) {
  const b = new Uint8Array(len + (tail?.byteLength ?? 0));
  const dv = new DataView(b.buffer);
  for (const [o, v] of u32) dv.setUint32(o, v, true);
  for (const [o, v] of u16) dv.setUint16(o, v, true);
  if (tail) b.set(tail, len);
  return b;
}
function zipOf(entries: readonly ZipEntry[]): Uint8Array {
  const [locals, cds] = [[] as Uint8Array[], [] as Uint8Array[]];
  let off = 0;
  for (const [n, content, opts] of entries) {
    const [raw, nm, m] = [typeof content === "string" ? enc.encode(content) : content, enc.encode(n), opts?.m ?? 8];
    const data = m === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const [crc, fl, d] = [crc32(raw) >>> 0, (opts?.fl ?? 0) | (opts?.dd ? 8 : 0), opts?.decl ?? raw.byteLength];
    const [zC, zL, zD] = opts?.dd ? [0, 0, 0] : [crc, data.byteLength, d];
    const lh = put(
      30,
      [[0, 0x04034b50], [14, zC], [18, zL], [22, zD]],
      [[4, 20], [6, fl], [8, m], [26, nm.byteLength]],
      nm,
    );
    const dd = opts?.dd
      ? put(16, [[0, 0x08074b50], [4, crc], [8, data.byteLength], [12, d]], [])
      : new Uint8Array(0);
    cds.push(put(
      46,
      [[0, 0x02014b50], [16, crc], [20, data.byteLength], [24, d], [42, off]],
      [[4, 20], [6, 20], [8, fl], [10, m], [28, nm.byteLength]],
      nm,
    ));
    locals.push(lh, data, dd);
    off += lh.byteLength + data.byteLength + dd.byteLength;
  }
  const cdSize = cds.reduce((n, p) => n + p.byteLength, 0);
  const eocd = put(22, [[0, 0x06054b50], [12, cdSize], [16, off]], [[8, entries.length], [10, entries.length]]);
  const out = new Uint8Array(off + cdSize + 22);
  let pos = 0;
  for (const p of [...locals, ...cds, eocd]) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}
const open = (entries: readonly ZipEntry[]) => OfficeArchive.open(zipOf(entries));
function expectCode(fn: () => unknown, code: string, retryable?: boolean) {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(OfficePreviewError);
  expect((caught as OfficePreviewError).code).toBe(code);
  if (retryable !== undefined) expect((caught as OfficePreviewError).retryable).toBe(retryable);
}
const stubBlobs = (url: string) => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue(url);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
};

afterEach(() => vi.restoreAllMocks());

describe("OfficeArchive security & XML/OPC helpers", () => {
  it("reads entries and blocks OLE2, encrypted, non-ZIP, traversal, overlap, ZIP64 & bombs", async () => {
    const ar = open([["word/document.xml", "<document><body/></document>", { dd: true }], ["word/media/i.png", PNG, { m: 0 }]]);
    expect([ar.has("word/document.xml"), ar.has("WORD/MEDIA/I.PNG")]).toEqual([true, true]);
    expect(new TextDecoder().decode(await ar.readBytes("word/document.xml"))).toContain("<document>");
    expect(detectSafeRasterMime((await ar.readBytes("word/media/i.png"))!)).toBe("image/png");

    const ov = zipOf([["a.xml", "<a/>", { m: 0 }], ["b.xml", "<b/>", { m: 0 }]]);
    const dv = new DataView(ov.buffer);
    const cd = dv.getUint32(ov.byteLength - 6, true);
    dv.setUint32(cd + 46 + dv.getUint16(cd + 28, true) + 42, 0, true);
    const z64 = zipOf([["a.xml", "<a/>", { m: 0 }]]);
    const zv = new DataView(z64.buffer);
    zv.setUint32(zv.getUint32(z64.byteLength - 6, true) + 20, 0xffffffff, true);

    const bads: [() => unknown, string, boolean?][] = [
      [() => OfficeArchive.open(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), "encrypted_or_legacy", false],
      [() => open([["a.xml", "x", { fl: 1 }]]), "encrypted_or_legacy"],
      [() => OfficeArchive.open(enc.encode("not zip")), "invalid_format"],
      [() => open([["../e.xml", "<x/>", { m: 0 }]]), "invalid_format"],
      [() => OfficeArchive.open(ov), "zip_limit"],
      [() => OfficeArchive.open(z64), "zip_limit"],
    ];
    for (const [fn, code, retry] of bads) expectCode(fn, code, retry);

    const bomb = zipOf([["s.xml", new Uint8Array(MAX_ENTRY_UNCOMPRESSED_BYTES + 2 * 1024 * 1024), { decl: 0 }]]);
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    await expect(OfficeArchive.open(bomb).readBytes("s.xml")).rejects.toMatchObject({ code: "zip_limit", retryable: false });
  });

  it("blocks XXE, unwraps AlternateContent, resolves OPC targets & checks rasters", async () => {
    const xxe = `<?xml version="1.0"?><!-- ${"A".repeat(6500)} --><!DOCTYPE f [<!ENTITY x "b">]><r>&x;</r>`;
    expectCode(() => parseOfficeXml(enc.encode(xxe), dom), "unsafe_xml");
    const mc = '<sld><AlternateContent><Choice><sp r:id="c1"/></Choice><Fallback><sp r:id="f1"/></Fallback></AlternateContent></sld>';
    const shapes = xmlEffectiveChildren(parseOfficeXml(enc.encode(mc), dom).documentElement, "sp");
    expect([shapes.length, xmlLocalName(shapes[0]!), xmlAttr(shapes[0]!, "id")]).toEqual([1, "sp", "c1"]);

    const opc: [string, string, string | undefined, string?][] = [
      ["ppt/slides/s1.xml", "../media/a.png", "ppt/media/a.png"],
      ["xl/workbook.xml", "/xl/worksheets/s1.xml", "xl/worksheets/s1.xml"],
      ["xl/workbook.xml", "worksheets/s1.xml", "xl/worksheets/s1.xml"],
      ["ppt/slides/s1.xml", "../../../etc/passwd", undefined],
      ["word/document.xml", "https://e.com/a.png", undefined, "External"],
      ["word/document.xml", "https://e.com/a.png", undefined],
    ];
    for (const [b, t, exp, m] of opc) expect(resolveOpcTarget(b, t, m)).toBe(exp);

    const rXml = rels(
      ["r1", "img", "media/a.png"],
      ["r2", "hl", "https://e.com/r", "External"],
      ["r3", "hl", "javascript:alert(1)", "External"],
    );
    const map = await parseRelationships(
      open([["word/_rels/document.xml.rels", rXml]]),
      "word/document.xml",
      dom,
    );
    expect([map.get("r1")?.resolvedPath, map.get("r2")?.external]).toEqual(["word/media/a.png", true]);
    expect([
      safeOfficeExternalUrl(map.get("r2")!.target),
      safeOfficeExternalUrl(map.get("r3")!.target),
    ]).toEqual(["https://e.com/r", undefined]);
    expect([
      detectSafeRasterMime(PNG),
      detectSafeRasterMime(enc.encode("<svg/>")),
      detectSafeRasterMime(Uint8Array.from([1, 0, 0, 0])),
    ]).toEqual(["image/png", undefined, undefined]);
  });
});

describe("DOCX, XLSX & PPTX parsers", () => {
  it("parses DOCX styles, cycles, lists, merged tables, safe links, images & block cap", async () => {
    stubBlobs("blob:d1");
    const tc = (b: string, p = "") => `<tc>${p ? `<tcPr>${p}</tcPr>` : ""}${b}</tc>`;
    const st = (id: string, b: string) => `<style styleId="${id}">${b}</style>`;
    const tbl = `<tbl><tr><trPr><tblHeader/></trPr>${tc(wp(wr("合")), '<gridSpan val="2"/>')}</tr>`
      + `<tr>${tc(wp(wr("跨")), '<vMerge val="restart"/>')}${tc(wp(wr("1")))}</tr>`
      + `<tr>${tc("<p/>", "<vMerge/>")}${tc(wp(wr("2")))}</tr></tbl>`;
    const body = [
      wp(wr("H"), '<pStyle val="CH1"/>'),
      wp(`<r><instrText>HYPERLINK</instrText><t>文 </t></r><del><r><delText>删</delText></r></del><hyperlink id="rOk">${wr("链")}</hyperlink><hyperlink id="rBad">${wr("险")}</hyperlink>`, '<pStyle val="CA"/>'),
      wp(wr("一"), '<numPr><ilvl val="0"/><numId val="10"/></numPr>'),
      wp(wr("子"), '<numPr><ilvl val="1"/><numId val="10"/></numPr>'),
      wp('<r><drawing><blip embed="rImg"/><blip link="rExt"/></drawing></r>'),
      tbl,
      '<sectPr><headerReference type="default" id="rHdr"/></sectPr>',
    ].join("");
    const reg = new BlobUrlRegistry();
    const dRels = rels(
      ["rImg", "img", "media/f.png"],
      ["rExt", "img", "https://e.com/p.png", "External"],
      ["rOk", "hl", "https://e.com/s", "External"],
      ["rBad", "hl", "javascript:alert(1)", "External"],
      ["rHdr", "hdr", "h1.xml"],
    );
    const styles = `<styles>`
      + st("H1", '<name val="heading 1"/><rPr><b/></rPr>')
      + st("CH1", '<basedOn val="H1"/>')
      + st("CA", '<basedOn val="CB"/>')
      + st("CB", '<basedOn val="CA"/>')
      + "</styles>";
    const num = '<numbering><abstractNum abstractNumId="1">'
      + '<lvl ilvl="0"><numFmt val="decimal"/></lvl>'
      + '<lvl ilvl="1"><numFmt val="bullet"/></lvl>'
      + '</abstractNum><num numId="10"><abstractNumId val="1"/></num></numbering>';
    const doc = await parseDocxArchive(open([
      ["word/styles.xml", styles],
      ["word/numbering.xml", num],
      ["word/_rels/document.xml.rels", dRels],
      ["word/media/f.png", PNG, { m: 0 }],
      ["word/h1.xml", `<hdr>${wp(wr("眉"))}</hdr>`],
      ["word/document.xml", `<document><body>${body}</body></document>`],
    ]), reg, dom);
    expect([doc.headerText, doc.truncatedBlocks, doc.images.length]).toEqual(["眉", false, 1]);
    expect(doc.blocks[0]).toMatchObject({ kind: "paragraph", role: "h1" });
    expect(doc.blocks[1]).toMatchObject({ runs: [{ text: "文 " }, { text: "链", href: "https://e.com/s" }, { text: "险" }] });
    expect(JSON.stringify(doc.blocks[1])).not.toMatch(/javascript:|HYPERLINK|删/);
    expect(doc.blocks.slice(2, 5)).toMatchObject([
      { list: { ordered: true, level: 0, ordinal: 1 } },
      { list: { ordered: false, level: 1 } },
      { runs: [{ kind: "image", image: { url: "blob:d1" } }] },
    ]);
    const t = doc.blocks[5];
    expect(t?.kind === "table" && [t.rows[0]?.[0]?.colSpan, t.rows[0]?.[0]?.isHeader, t.rows[1]?.[0]?.rowSpan, t.rows[2]?.[0]]).toEqual([2, true, 2, null]);
    const many = Array.from({ length: MAX_DOCX_BLOCKS + 20 }, (_, i) => wp(wr(`p${i}`))).join("");
    const capped = await parseDocxArchive(open([["word/document.xml", `<document><body>${many}</body></document>`]]), reg, dom);
    expect([capped.blocks.length, capped.truncatedBlocks]).toEqual([MAX_DOCX_BLOCKS, true]);
    reg.dispose(0);
  });

  it("parses XLSX dates, hidden sheets, shared formulas, huge merge clamp & bounds", async () => {
    const fmts: [number, string | undefined, boolean][] = [
      [14, undefined, true],
      [31, undefined, true],
      [55, undefined, true],
      [164, "yyyy-mm-dd", true],
      [165, 'yyyy"年"m"月"d"日"', true],
      [166, "[Red]#,##0.00", false],
      [168, "0.0\\s", false],
      [169, '#,##0.00" m"', false],
    ];
    for (const [id, f, ok] of fmts) expect(isExcelDateFormat(id, f)).toBe(ok);
    const dates = [
      formatExcelDate(46348, false, 14),
      formatExcelDate(1, false, 14),
      formatExcelDate(59, false, 14),
      formatExcelDate(61, false, 14),
      formatExcelDate(46348.4999999, false, 22),
      formatExcelDate(0, true, 14),
    ];
    expect([dates, columnIndexToLabel(0), columnIndexToLabel(26)]).toEqual([
      ["2026-11-22", "1900-01-01", "1900-02-28", "1900-03-01", "2026-11-22 12:00", "1904-01-01"],
      "A",
      "AA",
    ]);

    const rows = [
      `<row r="1">${cell("A1", "<v>0</v>", 't="s"')}${cell("B1", "<v>1</v>", 't="s"')}`
        + `${cell("C1", "<v>2</v>", 't="s"')}${cell("D1", "<is><t>合</t></is>", 't="inlineStr"')}</row>`,
      `<row r="2">${cell("A2", "<v>3</v>", 't="s"')}${cell("B2", "<v>12345.6</v>", 's="1"')}`
        + `${cell("C2", "<v>46348</v>", 's="2"')}${cell("D2", '<f t="shared" ref="D2:D3" si="0">SUM(B2:B2)</f>')}</row>`,
      `<row r="3">${cell("A3", "<is><t>B</t></is>", 't="inlineStr"')}${cell("B3", "<v>88</v>", 's="1"')}`
        + `${cell("C3", "<v>46349</v>", 's="2"')}${cell("D3", '<f t="shared" si="0"/>')}</row>`,
    ].join("");
    const sst = '<sst><si><t>项</t></si>'
      + '<si><r><t xml:space="preserve">营收 </t></r><r><t>总</t></r><rPh sb="0" eb="2"><t>y</t></rPh></si>'
      + '<si><t>日</t></si><si><t>A</t></si></sst>';
    const xStyles = '<styleSheet><numFmts>'
      + '<numFmt numFmtId="164" formatCode="[Red]#,##0.00"/>'
      + '<numFmt numFmtId="165" formatCode="yyyy-mm-dd"/>'
      + '</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>';
    const t0 = performance.now();
    const wb = await XlsxWorkbookSession.open(open([
      ["xl/workbook.xml", '<workbook><sheets><sheet name="H" sheetId="1" id="r1" state="hidden"/><sheet name="汇总" sheetId="2" id="r2"/></sheets></workbook>'],
      ["xl/_rels/workbook.xml.rels", rels(["r1", "ws", "/xl/worksheets/s1.xml"], ["r2", "ws", "/xl/worksheets/s2.xml"])],
      ["xl/sharedStrings.xml", sst],
      ["xl/styles.xml", xStyles],
      ["xl/worksheets/s1.xml", '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>s</t></is></c></row></sheetData></worksheet>'],
      ["xl/worksheets/s2.xml", `<worksheet><sheetViews><sheetView><pane ySplit="1"/></sheetView></sheetViews><sheetData>${rows}</sheetData><mergeCells><mergeCell ref="A5:XFD1048576"/></mergeCells></worksheet>`],
    ]), dom);
    const sh = await wb.loadSheet(0);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect([
      wb.meta.sheets.map((x) => x.name),
      sh.hasHeaderRow,
      sh.hasUncalculatedFormulas,
      sh.rows[0]?.[1]?.text,
      sh.rows[1]?.[2]?.text,
    ]).toEqual([["汇总"], true, true, "营收 总", "2026-11-22"]);
    expect([
      sh.rows[1]?.[1]?.text.includes("12,345.6"),
      sh.rows[1]?.[3]?.text,
      sh.rows[2]?.[3]?.text,
    ]).toEqual([true, "=SUM(B2:B2)", "=SUM(B2:B2)"]);

    const col = columnIndexToLabel(MAX_XLSX_COLS + 3);
    const bigRows = Array.from(
      { length: MAX_XLSX_ROWS + 12 },
      (_, i) => `<row r="${i + 1}">${cell(`A${i + 1}`, `<v>${i + 1}</v>`)}${cell(`${col}${i + 1}`, "<v>9</v>")}</row>`,
    ).join("");
    const big = await (await XlsxWorkbookSession.open(open([
      ["xl/workbook.xml", '<workbook><sheets><sheet name="Big" sheetId="1" id="r1"/></sheets></workbook>'],
      ["xl/_rels/workbook.xml.rels", rels(["r1", "ws", "worksheets/s1.xml"])],
      ["xl/worksheets/s1.xml", `<worksheet><sheetData>${bigRows}</sheetData></worksheet>`],
    ]), dom)).loadSheet(0);
    expect(big).toMatchObject({
      renderedRows: MAX_XLSX_ROWS,
      totalRows: MAX_XLSX_ROWS + 12,
      truncatedRows: true,
      truncatedCols: true,
      totalCols: MAX_XLSX_COLS + 4,
    });
  });

  it("parses PPTX slide order, groups, AlternateContent, tables, charts, notes & images", async () => {
    stubBlobs("blob:s1");
    const grp = `<grpSp><grpSpPr><xfrm><off x="100000" y="800000"/></xfrm></grpSpPr>${sp(`<txBody><p><pPr lvl="0"><buChar char="•"/></pPr>${wr("标")}</p><p><pPr lvl="1"/>${wr("32%")}</p></txBody>`)}</grpSp>`;
    const alt = `<AlternateContent><Choice>${sp(ap("唯一"), "", 85e4, 2e6)}</Choice><Fallback>${sp(ap("重复"))}</Fallback></AlternateContent>`;
    const tbl = gf(16e5, `<tbl><tr><tc gridSpan="2">${ap("头")}</tc><tc hMerge="1"><txBody><p/></txBody></tc></tr><tr><tc>${ap("东", "区")}</tc><tc>${ap("120")}</tc></tr></tbl>`);
    const pic = '<pic><nvPicPr><cNvPr id="8" name="a.png" descr="图"/></nvPicPr><blipFill><blip embed="rI"/></blipFill><spPr><xfrm><off x="100000" y="2600000"/></xfrm></spPr></pic>';
    const s2 = sld(sp(ap("底"), "", 3e6) + sp(ap("Q4"), "ctrTitle") + sp(ap("1"), "sldNum") + grp + alt + tbl + gf(22e5, '<chart id="rC"/>') + pic);
    const reg = new BlobUrlRegistry();
    const deck = await PptxDeckSession.open(open([
      ["ppt/presentation.xml", '<presentation><sldIdLst><sldId id="1" r:id="r2"/><sldId id="2" r:id="r1"/></sldIdLst></presentation>'],
      ["ppt/_rels/presentation.xml.rels", rels(["r1", "slide", "slides/s1.xml"], ["r2", "slide", "slides/s2.xml"])],
      ["ppt/slides/s2.xml", s2],
      ["ppt/slides/_rels/s2.xml.rels", rels(["rI", "img", "../media/a.png"], ["rN", "notesSlide", "../notesSlides/n2.xml"], ["rC", "chart", "../charts/c1.xml"])],
      ["ppt/media/a.png", PNG, { m: 0 }],
      ["ppt/charts/c1.xml", `<chartSpace><chart><title><tx><rich>${wp(wr("势"))}</rich></tx></title></chart></chartSpace>`],
      ["ppt/notesSlides/n2.xml", `<notes><cSld><spTree>${sp(ap("注"), "body")}${sp(ap("1"), "sldNum")}</spTree></cSld></notes>`],
      ["ppt/slides/s1.xml", sld(sp(ap("P2"), "title"))],
    ]), reg, dom);
    const first = await deck.loadSlide(0);
    expect([deck.meta.slideCount, first.number, first.title, first.notes, first.images.length, (await deck.loadSlide(1)).title]).toEqual([2, 1, "Q4", "注", 1, "P2"]);
    expect(first.blocks.map((b) => b.kind)).toEqual(["text", "text", "table", "chart", "image", "text"]);
    expect(first.blocks[0]).toMatchObject({ lines: [{ text: "标", level: 0, bullet: true }, { text: "32%", level: 1 }] });
    expect(first.blocks[2]).toEqual({ kind: "table", rows: [[{ text: "头", rowSpan: 1, colSpan: 2 }, null], [{ text: "东\n区", rowSpan: 1, colSpan: 1 }, { text: "120", rowSpan: 1, colSpan: 1 }]] });
    expect([first.blocks[1], first.blocks[3], first.blocks[5]]).toMatchObject([{ lines: [{ text: "唯一" }] }, { title: "势" }, { lines: [{ text: "底" }] }]);
    reg.dispose(0);
  });
});
