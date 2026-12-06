import { Tabs } from "@heroui/react";
import { useState } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { fetchOfficeArchive } from "./office-archive";
import { OfficeNotice, PreviewFeedback, useOfficeLoad } from "./office-preview-shell";
import { columnIndexToLabel, XlsxWorkbookSession } from "./xlsx-parser";
import "./office-preview.css";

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
                {Array.from({ length: sheet.renderedCols }, (_, col) => <th key={col} scope="col" className="kulo-xlsx-axis kulo-xlsx-axis--col">{columnIndexToLabel(col)}</th>)}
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
                      return <Tag key={cIdx} scope={hdr ? "col" : undefined} title={cell.formula} className={cls} rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined} colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}>{cell.text}</Tag>;
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {(sheet.truncatedRows || sheet.truncatedCols) && (
          <OfficeNotice>{tr(`仅预览前 ${sheet.renderedRows} 行 × ${sheet.renderedCols} 列（共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列），完整数据请下载或在默认应用打开。`, `Showing first ${sheet.renderedRows} × ${sheet.renderedCols} of ${sheet.totalRows} × ${sheet.totalCols}. Download or open in default app for the full sheet.`)}</OfficeNotice>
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
                {session.meta.sheets.map((item) => <Tabs.Tab key={item.index} id={String(item.index)} className="w-auto shrink-0 whitespace-nowrap">{item.name}<Tabs.Indicator /></Tabs.Tab>)}
              </Tabs.List>
            </Tabs.ListContainer>
            {meta}
          </div>
          {session.meta.sheets.map((item) => (
            <Tabs.Panel key={item.index} id={String(item.index)} className="flex min-h-0 w-full min-w-0 flex-1 flex-col p-0">{item.index === activeIndex ? body : null}</Tabs.Panel>
          ))}
        </Tabs>
      )}
    </div>
  );
}
