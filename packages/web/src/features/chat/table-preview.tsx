import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { translate as tr } from "../../kulo-i18n";
import { OfficeNotice } from "./office-preview-shell";
import "./table-preview.css";

export const MAX_XLSX_ROWS = 500;
export const MAX_XLSX_COLS = 50;
export type CellKind = "empty" | "text" | "number" | "boolean" | "error" | "formula";
export type Cell = { text: string; kind: CellKind; align: "left" | "right" | "center"; formula?: string; rowSpan: number; colSpan: number };
export type SheetData = {
  index: number; name: string; rows: (Cell | null)[][]; renderedRows: number; renderedCols: number;
  totalRows: number; totalCols: number; truncatedRows: boolean; truncatedCols: boolean; hasHeaderRow: boolean; hasUncalculatedFormulas: boolean;
};

export function columnIndexToLabel(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// The caller bounds decoded input. Count every record, allocate only the visible grid.
export function delimitedSheet(text: string, separator: "," | "\t", name: string): SheetData {
  const rows: Cell[][] = [];
  let row: Cell[] = [], value = "", quoted = false, col = 0, totalRows = 0, totalCols = 0;
  const field = () => {
    if (totalRows < MAX_XLSX_ROWS && col < MAX_XLSX_COLS) {
      row.push({ text: value, kind: "text", align: "left", rowSpan: 1, colSpan: 1 });
    }
    col++;
    value = "";
  };
  const record = () => {
    field();
    if (totalRows < MAX_XLSX_ROWS) rows.push(row);
    totalRows++;
    totalCols = Math.max(totalCols, col);
    row = [];
    col = 0;
  };
  for (let i = text.startsWith("\uFEFF") ? 1 : 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !value) quoted = true;
    else if (c === separator) field();
    else if (c === "\n" || c === "\r") {
      record();
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else value += c;
  }
  if (col || value || text.endsWith('"')) record();
  return {
    name, index: 0, rows, totalRows, totalCols, renderedRows: rows.length, renderedCols: Math.min(MAX_XLSX_COLS, totalCols),
    truncatedRows: totalRows > MAX_XLSX_ROWS, truncatedCols: totalCols > MAX_XLSX_COLS, hasHeaderRow: totalRows > 1, hasUncalculatedFormulas: false,
  };
}

export type SheetPositions = Map<number, { left: number; top: number }>;

export function PreviewTable({ sheet, positions, truncated }: { sheet: SheetData; positions?: SheetPositions; truncated?: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const [canPan, setCanPan] = useState(false);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const saved = positions?.get(sheet.index);
    el.scrollLeft = saved?.left ?? 0;
    el.scrollTop = saved?.top ?? 0;
    const measure = () => setCanPan(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    if (el.firstElementChild) obs.observe(el.firstElementChild);
    return () => {
      obs.disconnect();
      positions?.set(sheet.index, { left: el.scrollLeft, top: el.scrollTop });
    };
  }, [sheet, positions]);
  const begin = (e: PointerEvent<HTMLDivElement>) => {
    if (!canPan || e.pointerType !== "mouse" || e.button !== 0 || e.shiftKey || e.target === e.currentTarget) return;
    const el = e.currentTarget;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.id !== e.pointerId) return;
    const el = e.currentTarget;
    if (!el.hasAttribute("data-dragging")) {
      if (Math.hypot(start.x - e.clientX, start.y - e.clientY) < 4) return;
      el.setAttribute("data-dragging", "");
      if (el.contains(document.getSelection()?.anchorNode ?? null)) document.getSelection()?.removeAllRanges();
    }
    el.scrollLeft = start.left + start.x - e.clientX;
    el.scrollTop = start.top + start.y - e.clientY;
  };
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.removeAttribute("data-dragging");
  };
  if (!sheet.renderedRows || !sheet.renderedCols) return <p className="m-0 p-3 text-center text-sm text-muted">{tr("空工作表", "Empty worksheet")}</p>;
  return (
    <>
      <div ref={viewport} className="kulo-xlsx-scroll scrollbar" role="region" aria-label={sheet.name} tabIndex={0}
        data-pannable={canPan || undefined} onPointerDown={begin} onPointerMove={move}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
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
      {(truncated || sheet.truncatedRows || sheet.truncatedCols) && (
        <OfficeNotice>
          {tr(`仅预览前 ${sheet.renderedRows} 行 × ${sheet.renderedCols} 列，可打开原文件查看完整数据。`, `Showing the first ${sheet.renderedRows} × ${sheet.renderedCols}. Open the original for the full sheet.`)}
        </OfficeNotice>
      )}
    </>
  );
}
