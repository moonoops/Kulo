import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Modal, Pagination, SearchField, Table, type Selection } from "@heroui/react";
import { getUiTableRowIds, type UiValue } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";

export type DataColumn = { key: string; label: string };
export type DataRow = Record<string, string | number | boolean | null>;
export type TableSort = { column: string | number; direction: "ascending" | "descending" };
export type KeyedTableRow = { id: string; data: DataRow; sourceIndex: number };
export type TableSelectionMode = "single" | "multiple";
type TableSelection = { mode: TableSelectionMode; value: UiValue | undefined; onChange: (value: UiValue) => void; isDisabled?: boolean; error?: string };
type BodySelection = { mode: TableSelectionMode; selectedKeys: Set<string>; onChange: (selection: Selection) => void; isDisabled?: boolean; error?: string };

const PAGE_SIZE = 8;

function csvCell(value: DataRow[string] | undefined): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && (/^[\s\u0000-\u001f\u007f\u200b\ufeff]*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/u.test(text))) text = `\t${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function buildTableCsv(columns: readonly DataColumn[], rows: readonly DataRow[]): string {
  const names = new Set(columns.map((c) => c.key));
  const full = [...columns];
  for (const row of rows) for (const key of Object.keys(row)) if (!names.has(key)) {
    names.add(key);
    full.push({ key, label: key });
  }
  return [full.map((c) => csvCell(c.label)).join(","), ...rows.map((row) => full.map((c) => csvCell(row[c.key])).join(","))].join("\r\n") + "\r\n";
}

export const tableCsvFileName = (caption?: string) =>
  `${(caption || "数据表").replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").trim().replace(/^\.+/u, "").trim().slice(0, 80) || "数据表"}.csv`;

export const displayTableValue = (value: DataRow[string] | undefined) =>
  value === null || value === undefined ? "—" : typeof value === "boolean" ? (value ? "是" : "否") : String(value);

export function keyedTableRows(rows: DataRow[], rowKey?: string): KeyedTableRow[] {
  const ids = getUiTableRowIds({ rows, rowKey });
  return rows.map((data, sourceIndex) => ({ id: ids[sourceIndex]!, data, sourceIndex }));
}

export function tableView(rows: KeyedTableRow[], columns: DataColumn[], query: string, sort: TableSort | undefined, page: number, pageSize: number) {
  const term = query.trim().toLocaleLowerCase("zh-CN");
  const filtered = term ? rows.filter(({ data }) => columns.some((c) => displayTableValue(data[c.key]).toLocaleLowerCase("zh-CN").includes(term))) : rows;
  const ordered = sort
    ? [...filtered].sort((a, b) => {
        const l = a.data[sort.column];
        const r = b.data[sort.column];
        const diff = typeof l === "number" && typeof r === "number" ? l - r : displayTableValue(l).localeCompare(displayTableValue(r), "zh-CN", { numeric: true });
        return (sort.direction === "ascending" ? 1 : -1) * diff;
      })
    : filtered;
  const pageCount = Math.max(1, Math.ceil(ordered.length / pageSize));
  const current = Math.min(Math.max(1, page), pageCount);
  return { rows: ordered.slice((current - 1) * pageSize, current * pageSize), total: ordered.length, page: current, pageCount };
}

export function selectedTableIds(value: UiValue | undefined, mode: TableSelectionMode, sourceIds: readonly string[]): string[] {
  const selected = new Set(mode === "multiple" ? (Array.isArray(value) ? value : []) : typeof value === "string" ? [value] : []);
  return sourceIds.filter((id) => selected.has(id));
}

export function tableSelectionValue(
  selection: "all" | ReadonlySet<string | number>, mode: TableSelectionMode,
  sourceIds: readonly string[], visibleIds: readonly string[], previous: UiValue | undefined,
): string | string[] | null {
  const ids = selection === "all" ? [...visibleIds] : [...selection].map(String);
  const known = new Set(sourceIds);
  if (ids.some((id) => !known.has(id))) throw new Error("Table selection contains an unknown row ID");
  if (mode === "single") {
    if (ids.length > 1) throw new Error("Single-selection tables accept one row ID");
    return ids[0] ?? null;
  }
  const visible = new Set(visibleIds);
  const next = new Set([...selectedTableIds(previous, mode, sourceIds).filter((id) => !visible.has(id)), ...ids]);
  return sourceIds.filter((id) => next.has(id));
}

const SelCheck = (p: { ariaLabel: string; isDisabled?: boolean; variant?: "secondary" }) => (
  <Checkbox slot="selection" variant={p.variant} aria-label={p.ariaLabel} isDisabled={p.isDisabled}>
    <Checkbox.Content className="kulo-genui-table-check"><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
  </Checkbox>
);

function TableBody(p: { columns: DataColumn[]; rows: KeyedTableRow[]; caption?: string; sort?: TableSort; onSortChange: (sort: TableSort) => void; selection?: BodySelection }) {
  useI18n();
  const errorId = useId();
  return (
    <>
      <Table className="min-w-0 max-w-full" variant="secondary">
        <Table.ScrollContainer>
          <Table.Content
            aria-label={p.caption || tr("数据表", "Data table")} sortDescriptor={p.sort} onSortChange={p.onSortChange}
            selectionMode={p.selection?.mode ?? "none"} selectionBehavior="toggle" selectedKeys={p.selection?.selectedKeys}
            onSelectionChange={p.selection?.onChange} disabledKeys={p.selection?.isDisabled ? p.rows.map((r) => r.id) : undefined}
            disabledBehavior="selection" aria-invalid={p.selection?.error ? true : undefined} aria-describedby={p.selection?.error ? errorId : undefined}
          >
            <Table.Header>
              {p.selection && (
                <Table.Column id="__kulo-selection" className="whitespace-nowrap" textValue={tr("选择", "Select")}>
                  {p.selection.mode === "multiple" ? <SelCheck ariaLabel={tr("选择本页全部行", "Select all rows on this page")} isDisabled={p.selection.isDisabled || !p.rows.length} /> : <span>{tr("选择", "Select")}</span>}
                </Table.Column>
              )}
              {p.columns.map((col, idx) => <Table.Column key={col.key} id={col.key} isRowHeader={idx === 0} allowsSorting className="whitespace-nowrap">{col.label}</Table.Column>)}
            </Table.Header>
            <Table.Body renderEmptyState={() => <span className="text-xs text-muted">{tr("暂无数据", "No data")}</span>}>
              {p.rows.map((row) => {
                const first = displayTableValue(row.data[p.columns[0]!.key]);
                return (
                  <Table.Row key={row.id} id={row.id} textValue={first}>
                    {p.selection && <Table.Cell><SelCheck variant="secondary" ariaLabel={tr(`选择${first}`, `Select ${first}`)} isDisabled={p.selection.isDisabled} /></Table.Cell>}
                    {p.columns.map((col) => <Table.Cell key={col.key}>{displayTableValue(row.data[col.key])}</Table.Cell>)}
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      {p.selection?.error && <p id={errorId} className="m-0 text-sm text-danger">{p.selection.error}</p>}
    </>
  );
}

export function DataTable(props: { columns: DataColumn[]; rows: DataRow[]; caption?: string; rowKey?: string; selection?: TableSelection }) {
  useI18n();
  const [sort, setSort] = useState<TableSort>();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [exportError, setExportError] = useState<string>();
  const downloadUrl = useRef<string | undefined>(undefined);
  const source = useMemo(() => keyedTableRows(props.rows, props.rowKey), [props.rows, props.rowKey]);
  const sourceIds = source.map((r) => r.id);
  const view = useMemo(() => tableView(source, props.columns, query, sort, page, PAGE_SIZE), [source, props.columns, query, sort, page]);
  const visibleIds = view.rows.map((r) => r.id);
  const selected = props.selection ? selectedTableIds(props.selection.value, props.selection.mode, sourceIds) : [];
  const selection: BodySelection | undefined = props.selection ? {
    mode: props.selection.mode, selectedKeys: new Set(selected.filter((id) => visibleIds.includes(id))),
    isDisabled: props.selection.isDisabled, error: props.selection.error,
    onChange: (next) => { if (props.selection && !props.selection.isDisabled) props.selection.onChange(tableSelectionValue(next, props.selection.mode, sourceIds, visibleIds, props.selection.value)); },
  } : undefined;

  useEffect(() => () => { if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current); }, []);

  const exportCsv = () => {
    setExportError(undefined);
    try {
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
      const url = URL.createObjectURL(new Blob(["\ufeff", buildTableCsv(props.columns, props.rows)], { type: "text/csv;charset=utf-8" }));
      downloadUrl.current = url;
      const link = Object.assign(document.createElement("a"), { href: url, download: tableCsvFileName(props.caption) });
      document.body.append(link);
      try { link.click(); } finally { link.remove(); }
    } catch {
      setExportError(tr("导出失败，请重试", "Export failed. Please retry."));
    }
  };

  const handleSearch = (next: string) => {
    setQuery(next);
    setPage(1);
  };
  const handleSort = (next: TableSort) => {
    setSort(next);
    setPage(1);
  };

  const renderTable = (searchVariant: "primary" | "secondary") => (
    <div className="flex min-w-0 flex-col gap-2">
      {props.rows.length > PAGE_SIZE && (
        <SearchField
          className="kulo-context-field" aria-label={tr("筛选表格", "Filter table")} value={query} variant={searchVariant} onChange={handleSearch}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={tr("筛选", "Filter")} /><SearchField.ClearButton className="kulo-genui-control" /></SearchField.Group>
        </SearchField>
      )}
      <TableBody {...props} rows={view.rows} sort={sort} onSortChange={handleSort} selection={selection} />
      {props.rows.length > PAGE_SIZE && (
        <Pagination size="sm" aria-label={tr("表格分页", "Table pagination")}>
          <Pagination.Summary>{view.total} {tr("项 · ", "items · ")}{view.page} / {view.pageCount}</Pagination.Summary>
          <Pagination.Content>
            <Pagination.Item><Pagination.Previous className="kulo-genui-control" isDisabled={view.page === 1} onPress={() => setPage(view.page - 1)} aria-label={tr("上一页", "Previous page")}><Pagination.PreviousIcon /></Pagination.Previous></Pagination.Item>
            <Pagination.Item><Pagination.Next className="kulo-genui-control" isDisabled={view.page === view.pageCount} onPress={() => setPage(view.page + 1)} aria-label={tr("下一页", "Next page")}><Pagination.NextIcon /></Pagination.Next></Pagination.Item>
          </Pagination.Content>
        </Pagination>
      )}
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        {props.caption && <span className="text-sm text-muted">{props.caption}</span>}
        {selected.length > 0 && <span className="text-sm text-muted" role="status">{tr("已选 ", "Selected ")}{selected.length}</span>}
        <div className="ms-auto flex items-center gap-2">
          <Button size="sm" variant="ghost" className="kulo-genui-control" aria-label={tr(`导出${props.caption || "数据表"} CSV`, `Export ${props.caption || "data table"} as CSV`)} onPress={exportCsv}>{tr("导出", "Export")}</Button>
          <Modal>
            <Button size="sm" variant="ghost" className="kulo-genui-control" aria-label={tr(`展开${props.caption || "数据表"}`, `Expand ${props.caption || "data table"}`)}>{tr("展开", "Expand")}</Button>
            <Modal.Backdrop>
              <Modal.Container size="cover" scroll="inside">
                <Modal.Dialog className="kulo-genui-table-dialog">
                  <Modal.CloseTrigger className="kulo-genui-control" />
                  <Modal.Header><Modal.Heading>{props.caption || tr("数据表", "Data table")}</Modal.Heading></Modal.Header>
                  <Modal.Body>{renderTable("secondary")}{exportError && <p className="m-0 text-sm text-danger" role="alert">{exportError}</p>}</Modal.Body>
                  <Modal.Footer><Button size="sm" variant="secondary" className="kulo-genui-control" onPress={exportCsv}>{tr("导出 CSV", "Export CSV")}</Button></Modal.Footer>
                </Modal.Dialog>
              </Modal.Container>
            </Modal.Backdrop>
          </Modal>
        </div>
      </div>
      {renderTable("primary")}
      {exportError && <p className="m-0 text-sm text-danger" role="alert">{exportError}</p>}
    </div>
  );
}

export function DataChart({ type, data, label }: { type: "bar" | "line"; data: { label: string; value: number }[]; label?: string }) {
  useI18n();
  const [showData, setShowData] = useState(false);
  const low = Math.min(0, ...data.map((d) => d.value));
  const high = Math.max(1, ...data.map((d) => d.value));
  const y = (v: number) => 12 + ((high - v) / (high - low || 1)) * 126;
  const step = 480 / Math.max(data.length, 1);
  const title = label || tr("图表", "Chart");

  return (
    <figure className="m-0 flex min-w-0 flex-col gap-2">
      <figcaption className="flex items-center justify-between gap-3">
        <span className="text-sm text-muted">{title}</span>
        <Button size="sm" variant="ghost" className="kulo-genui-control" onPress={() => setShowData((v) => !v)} aria-pressed={showData}>{showData ? tr("查看图表", "View chart") : tr("查看数据", "View data")}</Button>
      </figcaption>
      {showData ? (
        <DataTable columns={[{ key: "label", label: tr("项目", "Item") }, { key: "value", label: tr("数值", "Value") }]} rows={data} />
      ) : (
        <>
          <svg viewBox="0 0 480 150" className="h-auto max-h-[180px] w-full text-accent" role="img" aria-label={title}>
            <title>{title}</title>
            <line x1="0" x2={480} y1={y(0)} y2={y(0)} className="kulo-genui-chart-baseline" />
            {type === "line" && <polyline points={data.map((d, i) => `${step * (i + 0.5)},${y(d.value)}`).join(" ")} fill="none" stroke="currentColor" strokeWidth="2.5" />}
            {data.map((item, i) => type === "bar"
              ? <rect key={i} x={step * i + step * 0.22} y={Math.min(y(item.value), y(0))} width={step * 0.56} height={Math.max(1, Math.abs(y(item.value) - y(0)))} rx="3" fill="currentColor"><title>{`${item.label}：${item.value}`}</title></rect>
              : <circle key={i} cx={step * (i + 0.5)} cy={y(item.value)} r="3.5" fill="currentColor"><title>{`${item.label}：${item.value}`}</title></circle>)}
          </svg>
          <div className="flex gap-1 text-xs text-muted" aria-hidden="true">
            {data.map((item, i) => <span key={i} className="min-w-0 flex-1 truncate text-center">{item.label}</span>)}
          </div>
        </>
      )}
    </figure>
  );
}
