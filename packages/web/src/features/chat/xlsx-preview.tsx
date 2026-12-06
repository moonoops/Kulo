import { Tabs } from "@heroui/react";
import { useState } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import {
  fetchOfficeArchive, isXmlTrue, OfficeArchive, OfficePreviewError, parseRelationships, relPath,
  xAttrAt, xChild, xKidsAt, xmlAttr, xmlEffectiveChildren as kids, xmlLocalName,
} from "./office-archive";
import { OfficeNotice, PreviewFeedback, useOfficeLoad } from "./office-preview-shell";
import "./chat-ui.css";

const MAX_SHEETS = 20;
export const MAX_XLSX_ROWS = 500;
export const MAX_XLSX_COLS = 50;
const MAX_MERGES = 2_000;
type CellKind = "empty" | "text" | "number" | "boolean" | "error" | "formula";
type Cell = { text: string; kind: CellKind; align: "left" | "right" | "center"; formula?: string; rowSpan: number; colSpan: number };
type SheetData = {
  index: number; name: string; rows: (Cell | null)[][]; renderedRows: number; renderedCols: number;
  totalRows: number; totalCols: number; truncatedRows: boolean; truncatedCols: boolean; hasHeaderRow: boolean; hasUncalculatedFormulas: boolean;
};
type StyleFmt = { numFmtId: number; formatCode?: string };

const isDateId = (id: number) => (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
const isTimeId = (id: number) => (id >= 18 && id <= 21) || (id >= 45 && id <= 47);

export function columnIndexToLabel(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref: string): { row: number; col: number } | undefined {
  const m = /^([A-Za-z]{1,4})(\d{1,7})$/.exec(ref.trim());
  const row = m ? Number(m[2]) : NaN;
  if (!m || !Number.isSafeInteger(row) || row < 1) return undefined;
  let col = 0;
  for (const ch of m[1]!.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: row - 1, col: col - 1 };
}

const stripLit = (code: string) =>
  (code.split(";", 1)[0] ?? "").replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "").replace(/[_*]./g, "");
export const isExcelDateFormat = (id?: number, code?: string) =>
  (id !== undefined && isDateId(id)) || (Boolean(code) && !/[#0]/.test(stripLit(code!)) && /(?:y+|d+|h+|s+|m{1,5})/i.test(stripLit(code!)));
const isTimeOnly = (id?: number, code?: string) =>
  (id !== undefined && isTimeId(id)) || Boolean(code && !/[yd]/i.test(stripLit(code)) && /[hs]/i.test(stripLit(code)));
const p2 = (n: number) => String(n).padStart(2, "0");
const plainNum = (v: number) => (!Number.isFinite(v) ? String(v) : Object.is(v, -0) ? "0" : Number.isInteger(v) ? String(v) : Number(v.toPrecision(12)).toString());

export function formatExcelDate(serial: number, date1904: boolean, id?: number, code?: string): string {
  if (!Number.isFinite(serial) || serial < 0 || serial >= 2_958_466) return plainNum(serial);
  const totalSec = Math.round(serial * 86_400);
  if (isTimeOnly(id, code) || (serial < 1 && !date1904)) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return s > 0 ? `${p2(h)}:${p2(m)}:${p2(s)}` : `${p2(h)}:${p2(m)}`;
  }
  let days = Math.floor(totalSec / 86_400);
  const sec = totalSec - days * 86_400;
  if (!date1904 && days > 0 && days < 60) days += 1;
  const d = new Date((date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + days * 86_400_000 + sec * 1000);
  const ymd = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  if (sec === 0) return ymd;
  const hm = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  return d.getUTCSeconds() > 0 ? `${ymd} ${hm}:${p2(d.getUTCSeconds())}` : `${ymd} ${hm}`;
}

function formatNumeric(raw: string, style: StyleFmt | undefined, date1904: boolean): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  if (isExcelDateFormat(style?.numFmtId, style?.formatCode)) return formatExcelDate(num, date1904, style?.numFmtId, style?.formatCode);
  const stripped = style?.formatCode ? stripLit(style.formatCode) : "";
  if (style?.numFmtId === 9 || style?.numFmtId === 10 || stripped.includes("%")) return `${Number((num * 100).toPrecision(10))}%`;
  if (stripped.includes(",")) {
    const dec = /\.([0#]+)/.exec(stripped);
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: dec ? Math.min(dec[1]!.length, 6) : 2 }).format(num);
  }
  return plainNum(num);
}

const richText = (box?: Element) =>
  kids(box).map((c) => (xmlLocalName(c) === "t" ? (c.textContent ?? "") : xmlLocalName(c) === "r" ? kids(c, "t").map((t) => t.textContent ?? "").join("") : "")).join("");

function parseStyles(doc?: Document): StyleFmt[] {
  const custom = new Map<number, string>();
  for (const f of xKidsAt(doc?.documentElement, "numFmts", "numFmt")) {
    const id = Number(xmlAttr(f, "numFmtId"));
    const code = xmlAttr(f, "formatCode");
    if (Number.isInteger(id) && code !== undefined) custom.set(id, code);
  }
  return xKidsAt(doc?.documentElement, "cellXfs", "xf").map((xf) => {
    const raw = Number(xmlAttr(xf, "numFmtId") ?? 0);
    const numFmtId = Number.isInteger(raw) ? raw : 0;
    return { numFmtId, formatCode: custom.get(numFmtId) };
  });
}

function parseMerges(root: Element) {
  const masters = new Map<string, { rowSpan: number; colSpan: number }>();
  const covered = new Set<string>();
  for (const node of xKidsAt(root, "mergeCells", "mergeCell").slice(0, MAX_MERGES)) {
    const parts = xmlAttr(node, "ref")?.split(":");
    const [a, b] = parts?.length === 2 ? [parseCellRef(parts[0]!), parseCellRef(parts[1]!)] : [];
    if (!a || !b) continue;
    const [r1, c1] = [Math.min(a.row, b.row), Math.min(a.col, b.col)];
    if (r1 >= MAX_XLSX_ROWS || c1 >= MAX_XLSX_COLS) continue;
    const [r2, c2] = [Math.min(Math.max(a.row, b.row), MAX_XLSX_ROWS - 1), Math.min(Math.max(a.col, b.col), MAX_XLSX_COLS - 1)];
    if (r2 === r1 && c2 === c1) continue;
    masters.set(`${r1}:${c1}`, { rowSpan: r2 - r1 + 1, colSpan: c2 - c1 + 1 });
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (r !== r1 || c !== c1) covered.add(`${r}:${c}`);
  }
  return { masters, covered };
}

function decodeCell(el: Element, shared: readonly string[], styles: readonly StyleFmt[], date1904: boolean): [string, CellKind, "left" | "right" | "center"] {
  const t = xmlAttr(el, "t") ?? "";
  const v = xChild(el, "v")?.textContent ?? undefined;
  if (t === "s") {
    const i = v !== undefined ? Number(v) : NaN;
    const text = Number.isInteger(i) && i >= 0 && i < shared.length ? shared[i]! : "";
    return [text, text ? "text" : "empty", "left"];
  }
  if (t === "inlineStr") {
    const text = richText(xChild(el, "is"));
    return [text, text ? "text" : "empty", "left"];
  }
  if (t === "str") return [v ?? "", v ? "text" : "empty", "left"];
  if (t === "b") return [isXmlTrue(v) ? "TRUE" : "FALSE", "boolean", "center"];
  if (t === "e") return [v ?? "#ERR", "error", "center"];
  if (!v) return ["", "empty", "left"];
  const idx = Number(xmlAttr(el, "s"));
  const style = Number.isInteger(idx) ? styles[idx] : undefined;
  const kind = isExcelDateFormat(style?.numFmtId, style?.formatCode) ? "text" : "number";
  return [formatNumeric(v, style, date1904), kind, kind === "number" ? "right" : "left"];
}

export class XlsxWorkbookSession {
  private shared?: string[];
  private readonly cache = new Map<number, SheetData>();
  private constructor(
    private readonly ar: OfficeArchive,
    readonly meta: { sheets: { index: number; name: string; path: string }[]; totalVisibleSheets: number; truncatedSheets: boolean; date1904: boolean },
    private readonly styles: StyleFmt[],
    private readonly dp?: DOMParser,
  ) {}

  static async open(ar: OfficeArchive, dp?: DOMParser, sig?: AbortSignal): Promise<XlsxWorkbookSession> {
    const wbDoc = await ar.requireXml("xl/workbook.xml", "未找到 Excel 工作簿内容，无法预览", dp, sig);
    const [rels, stylesDoc] = await Promise.all([parseRelationships(ar, "xl/workbook.xml", dp, sig), ar.readXml("xl/styles.xml", dp, sig)]);
    const all: { name: string; path: string; hidden: boolean }[] = [];
    for (const el of xKidsAt(wbDoc.documentElement, "sheets", "sheet")) {
      const path = relPath(rels, el);
      if (!path || !ar.has(path)) continue;
      const state = xmlAttr(el, "state")?.toLowerCase();
      all.push({ name: xmlAttr(el, "name") || `Sheet ${all.length + 1}`, path, hidden: state === "hidden" || state === "veryhidden" });
    }
    const vis = all.filter((s) => !s.hidden);
    const chosen = vis.length ? vis : all.slice(0, 1);
    if (!chosen.length) throw new OfficePreviewError("invalid_format", "工作簿中无可预览的工作表");
    return new XlsxWorkbookSession(ar, {
      sheets: chosen.slice(0, MAX_SHEETS).map((s, index) => ({ index, name: s.name, path: s.path })),
      totalVisibleSheets: chosen.length, truncatedSheets: chosen.length > MAX_SHEETS,
      date1904: isXmlTrue(xAttrAt(wbDoc.documentElement, "date1904", "workbookPr")),
    }, parseStyles(stylesDoc), dp);
  }

  async loadSheet(index: number, sig?: AbortSignal): Promise<SheetData> {
    const cached = this.cache.get(index);
    if (cached) return cached;
    const desc = this.meta.sheets[index];
    if (!desc) throw new OfficePreviewError("invalid_format", "请求的工作表不存在");
    if (!this.shared) this.shared = kids((await this.ar.readXml("xl/sharedStrings.xml", this.dp, sig))?.documentElement, "si").map(richText);
    const doc = await this.ar.requireXml(desc.path, "工作表内容缺失，无法预览", this.dp, sig);
    const frozen = Math.max(0, ...xKidsAt(doc.documentElement, "sheetViews", "sheetView").map((v) => Math.floor(Number(xAttrAt(v, "ySplit", "pane")) || 0)));
    const { masters, covered } = parseMerges(doc.documentElement);
    const grid = new Map<string, Cell>();
    const sharedF = new Map<string, string>();
    let [totalRows, totalCols, maxRow, maxCol, nextRow] = [0, 0, -1, -1, 0];
    let hasUncalculatedFormulas = false;
    for (const rowEl of xKidsAt(doc.documentElement, "sheetData", "row")) {
      const parsed = xmlAttr(rowEl, "r") ? Number(xmlAttr(rowEl, "r")) - 1 : nextRow;
      const rowIdx = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : nextRow;
      nextRow = rowIdx + 1;
      let nextCol = 0;
      let hasData = false;
      for (const cellEl of kids(rowEl, "c")) {
        const ref = parseCellRef(xmlAttr(cellEl, "r") ?? "");
        const colIdx = ref ? ref.col : nextCol;
        const effRow = ref ? ref.row : rowIdx;
        nextCol = colIdx + 1;
        const fEl = xChild(cellEl, "f");
        let fText: string | undefined;
        if (fEl) {
          const rawF = (fEl.textContent ?? "").trim();
          const si = xmlAttr(fEl, "t") === "shared" ? xmlAttr(fEl, "si") : undefined;
          if (si !== undefined && rawF) sharedF.set(si, rawF);
          fText = si !== undefined ? (rawF || sharedF.get(si) || "") : rawF;
        }
        let [text, kind, align] = decodeCell(cellEl, this.shared, this.styles, this.meta.date1904);
        if (fEl && kind === "empty") {
          hasUncalculatedFormulas = true;
          [text, kind, align] = [fText ? `=${fText}` : "=公式", "formula", "left"];
        }
        if (kind === "empty") continue;
        hasData = true;
        totalCols = Math.max(totalCols, colIdx + 1);
        if (effRow < MAX_XLSX_ROWS && colIdx < MAX_XLSX_COLS) {
          const key = `${effRow}:${colIdx}`;
          const m = masters.get(key);
          const rowSpan = m?.rowSpan ?? 1;
          const colSpan = m?.colSpan ?? 1;
          grid.set(key, { text, kind, align, ...(fText ? { formula: `=${fText}` } : {}), rowSpan, colSpan });
          maxRow = Math.max(maxRow, effRow + rowSpan - 1);
          maxCol = Math.max(maxCol, colIdx + colSpan - 1);
        }
      }
      if (hasData) totalRows = Math.max(totalRows, rowIdx + 1);
    }
    const renderedRows = maxRow >= 0 ? Math.min(maxRow + 1, MAX_XLSX_ROWS) : 0;
    const renderedCols = maxCol >= 0 ? Math.min(maxCol + 1, MAX_XLSX_COLS) : 0;
    const rows = Array.from({ length: renderedRows }, (_, r) =>
      Array.from({ length: renderedCols }, (_, c): Cell | null => {
        const key = `${r}:${c}`;
        if (covered.has(key)) return null;
        const m = masters.get(key);
        const base = grid.get(key) ?? { text: "", kind: "empty" as const, align: "left" as const, rowSpan: m?.rowSpan ?? 1, colSpan: m?.colSpan ?? 1 };
        return { ...base, rowSpan: Math.min(base.rowSpan, renderedRows - r), colSpan: Math.min(base.colSpan, renderedCols - c) };
      }),
    );
    const first = (rows[0] ?? []).filter((c): c is Cell => c !== null && c.kind !== "empty");
    const data: SheetData = {
      index, name: desc.name, rows, renderedRows, renderedCols,
      totalRows: Math.max(totalRows, renderedRows), totalCols: Math.max(totalCols, renderedCols),
      truncatedRows: totalRows > MAX_XLSX_ROWS, truncatedCols: totalCols > MAX_XLSX_COLS,
      hasHeaderRow: renderedRows > 0 && (frozen >= 1 || (renderedRows >= 2 && first.length > 0 && first.every((c) => c.kind === "text"))),
      hasUncalculatedFormulas,
    };
    this.cache.set(index, data);
    return data;
  }
}

const BAR = "kulo-xlsx-bar flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2";

export default function XlsxPreview({ asset }: { asset: ChatAttachment }) {
  useI18n();
  const [activeIndex, setActiveIndex] = useState(0);
  const { data: session, error, setError, retry } = useOfficeLoad(
    [asset.id],
    async (sig) => {
      setActiveIndex(0);
      return XlsxWorkbookSession.open(await fetchOfficeArchive(asset.id, sig), undefined, sig);
    },
    { fallbackError: tr("表格预览失败", "Unable to preview spreadsheet") },
  );
  const { data: sheet, loading } = useOfficeLoad(
    [session, activeIndex],
    (sig) => session!.loadSheet(activeIndex, sig),
    { enabled: Boolean(session), fallbackError: tr("工作表解析失败", "Unable to parse worksheet"), onError: setError },
  );
  if (error) return <PreviewFeedback error={error.message} retryable={error.retryable} onRetry={retry} />;
  if (!session) return <PreviewFeedback loadingText={tr("正在加载表格", "Loading spreadsheet")} />;

  const meta = sheet && (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
      <span>{tr(`${sheet.totalRows} 行 × ${sheet.totalCols} 列`, `${sheet.totalRows} × ${sheet.totalCols}`)}</span>
      {sheet.hasUncalculatedFormulas && <span>· {tr("含未计算公式", "Uncalculated formulas")}</span>}
      {session.meta.truncatedSheets && <span>· {tr(`仅展示前 ${session.meta.sheets.length} 个工作表`, `First ${session.meta.sheets.length} sheets`)}</span>}
    </div>
  );
  const body = loading || !sheet ? <PreviewFeedback loadingText={tr("正在加载工作表", "Loading worksheet")} />
    : !sheet.renderedRows || !sheet.renderedCols ? <p className="m-0 px-4 py-6 text-center text-sm text-muted">{tr("空工作表", "Empty worksheet")}</p>
    : (
      <>
        <div className="kulo-xlsx-scroll scrollbar min-h-0 min-w-0 flex-1 overflow-auto bg-surface" role="region" aria-label={sheet.name} tabIndex={0}>
          <table className="kulo-xlsx-table">
            <thead>
              <tr>
                <th scope="col" className="kulo-xlsx-axis kulo-xlsx-axis--corner" aria-label={tr("行号", "Row")} />
                {Array.from({ length: sheet.renderedCols }, (_, col) => (
                  <th key={col} scope="col" className="kulo-xlsx-axis kulo-xlsx-axis--col">{columnIndexToLabel(col)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((row, rIdx) => {
                const hdr = sheet.hasHeaderRow && rIdx === 0;
                const Tag = hdr ? "th" : "td";
                return (
                  <tr key={rIdx}>
                    <th scope="row" className="kulo-xlsx-axis kulo-xlsx-axis--row">{rIdx + 1}</th>
                    {row.map((cell, cIdx) => {
                      if (!cell) return null;
                      const cls = [
                        "kulo-xlsx-cell", hdr && "kulo-table-header bg-surface-secondary",
                        !hdr && cell.align === "right" && "text-right tabular-nums whitespace-nowrap",
                        !hdr && cell.align === "center" && "text-center whitespace-nowrap",
                        cell.kind === "formula" && "font-mono text-muted", cell.kind === "error" && "text-danger",
                      ].filter(Boolean).join(" ");
                      return (
                        <Tag key={cIdx} scope={hdr ? "col" : undefined} title={cell.formula} className={cls} rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined} colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}>
                          {cell.text}
                        </Tag>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {(sheet.truncatedRows || sheet.truncatedCols) && (
          <OfficeNotice>
            {tr(`仅预览前 ${sheet.renderedRows} 行 × ${sheet.renderedCols} 列（共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列），完整数据请下载或在默认应用打开。`, `Showing first ${sheet.renderedRows} × ${sheet.renderedCols} of ${sheet.totalRows} × ${sheet.totalCols}. Download or open in default app for the full sheet.`)}
          </OfficeNotice>
        )}
      </>
    );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {session.meta.sheets.length === 1 ? (
        <>
          <div className={BAR}><span className="text-sm font-semibold text-foreground">{session.meta.sheets[0]!.name}</span>{meta}</div>
          {body}
        </>
      ) : (
        <Tabs
          selectedKey={String(activeIndex)}
          onSelectionChange={(k) => {
            const n = Number(k);
            if (Number.isInteger(n) && n >= 0 && n < session.meta.sheets.length) setActiveIndex(n);
          }}
          className="flex min-h-0 w-full min-w-0 flex-1 flex-col"
        >
          <div className={BAR}>
            <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
              <Tabs.List aria-label={tr("工作表", "Worksheets")} className="w-max">
                {session.meta.sheets.map((item) => (
                  <Tabs.Tab key={item.index} id={String(item.index)} className="w-auto shrink-0 whitespace-nowrap">{item.name}<Tabs.Indicator /></Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.ListContainer>
            {meta}
          </div>
          {session.meta.sheets.map((item) => (
            <Tabs.Panel key={item.index} id={String(item.index)} className="flex min-h-0 w-full min-w-0 flex-1 flex-col p-0">
              {item.index === activeIndex ? body : null}
            </Tabs.Panel>
          ))}
        </Tabs>
      )}
    </div>
  );
}
