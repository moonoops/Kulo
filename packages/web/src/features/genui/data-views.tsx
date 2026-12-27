import { useEffect, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef as CP } from "react";
import { Button, Checkbox, Pagination, SearchField, Table } from "@heroui/react";
import { getUiTableRowIds, type UiValue } from "@kulo/protocol";
import { AppModal } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { isComposingKeyboardEvent } from "../shortcuts/shortcuts";

export type DataColumn = { key: string; label: string };
export type DataRow = Record<string, string | number | boolean | null>;
export type TableSort = { column: string | number; direction: "ascending" | "descending" };
export type KeyedTableRow = { id: string; data: DataRow; sourceIndex: number };
export type TableSelectionMode = "single" | "multiple";
type Mode = TableSelectionMode;
type TableSel = { mode: Mode; value: UiValue | undefined; onChange: (v: UiValue) => void; isDisabled?: boolean; error?: string };
const PAGE_SIZE = 8;
const CTRL = "kulo-genui-control";
const COL = "flex min-w-0 flex-col gap-2";
const ROW = "flex items-center justify-between gap-3";
const csvCell = (v: DataRow[string] | undefined) => {
  const s = v == null ? "" : String(v);
  return `"${(typeof v === "string" && /^([\s\u0000-\u001f\u007f\u200b\ufeff]*[=+\-@＝＋－＠]|[\t\r\n])/u.test(s) ? `\t${s}` : s).replaceAll('"', '""')}"`;
};
export function buildTableCsv(columns: readonly DataColumn[], rows: readonly DataRow[]) {
  const keys = new Set(columns.map((c) => c.key));
  const full = [...columns, ...[...new Set(rows.flatMap(Object.keys))].filter((k) => !keys.has(k)).map((k) => ({ key: k, label: k }))];
  return [full.map((c) => csvCell(c.label)).join(","), ...rows.map((r) => full.map((c) => csvCell(r[c.key])).join(","))].join("\r\n") + "\r\n";
}
export const tableCsvFileName = (caption?: string) =>
  `${(caption || "数据表").replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").trim().replace(/^\.+/u, "").trim().slice(0, 80) || "数据表"}.csv`;
export const displayTableValue = (v: DataRow[string] | undefined) => (v == null ? "—" : typeof v === "boolean" ? (v ? "是" : "否") : String(v));
const dv = displayTableValue;
const lc = (v: DataRow[string] | undefined) => dv(v).toLocaleLowerCase("zh-CN");
export const keyedTableRows = (rows: DataRow[], rowKey?: string): KeyedTableRow[] =>
  getUiTableRowIds({ rows, rowKey }).map((id, sourceIndex) => ({ id, data: rows[sourceIndex]!, sourceIndex }));
export function tableView(rows: KeyedTableRow[], cols: DataColumn[], query: string, sort: TableSort | undefined, page: number, size: number) {
  const q = lc(query.trim());
  const filt = query.trim() ? rows.filter(({ data }) => cols.some((c) => lc(data[c.key]).includes(q))) : rows;
  const ord = sort ? [...filt].sort((a, b) => {
    const [l, r] = [a.data[sort.column], b.data[sort.column]];
    return (sort.direction === "ascending" ? 1 : -1) * (typeof l === "number" && typeof r === "number" ? l - r : dv(l).localeCompare(dv(r), "zh-CN", { numeric: true }));
  }) : filt;
  const pageCount = Math.max(1, Math.ceil(ord.length / size));
  const cur = Math.min(Math.max(1, page), pageCount);
  return { rows: ord.slice((cur - 1) * size, cur * size), total: ord.length, page: cur, pageCount };
}
export function selectedTableIds(v: UiValue | undefined, mode: Mode, ids: readonly string[]) {
  const sel = new Set(mode === "multiple" ? (Array.isArray(v) ? v : []) : typeof v === "string" ? [v] : []);
  return ids.filter((id) => sel.has(id));
}
export function tableSelectionValue(sel: "all" | ReadonlySet<string | number>, mode: Mode, srcIds: readonly string[], visIds: readonly string[], prev: UiValue | undefined): string | string[] | null {
  const ids = sel === "all" ? [...visIds] : [...sel].map(String);
  const known = new Set(srcIds);
  if (ids.some((id) => !known.has(id))) throw new Error("Table selection contains an unknown row ID");
  if (mode === "single") {
    if (ids.length > 1) throw new Error("Single-selection tables accept one row ID");
    return ids[0] ?? null;
  }
  const vis = new Set(visIds);
  const next = new Set([...selectedTableIds(prev, mode, srcIds).filter((id) => !vis.has(id)), ...ids]);
  return srcIds.filter((id) => next.has(id));
}
const CtrlBtn = ({ variant = "ghost", ...p }: CP<typeof Button>) => <Button size="sm" variant={variant} className={CTRL} {...p} />;
const SelCheck = (p: { label: string; disabled?: boolean; variant?: "secondary" }) => (
  <Checkbox slot="selection" variant={p.variant} aria-label={p.label} isDisabled={p.disabled}>
    <Checkbox.Content className="kulo-genui-table-check"><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
  </Checkbox>
);
export function DataTable({ columns: cols, rows, caption, rowKey, selection: sel }: { columns: DataColumn[]; rows: DataRow[]; caption?: string; rowKey?: string; selection?: TableSel }) {
  const { t } = useI18n();
  const baseId = useId();
  const [st, setSt] = useState<{ sort?: TableSort; q: string; p: number; open: boolean; err?: string }>({ q: "", p: 1, open: false });
  const dl = useRef<string>(undefined);
  const patch = (u: Partial<typeof st>) => setSt((s) => ({ ...s, ...u }));
  const revoke = () => { if (dl.current) URL.revokeObjectURL(dl.current); };
  const src = useMemo(() => keyedTableRows(rows, rowKey), [rows, rowKey]);
  const sIds = src.map((r) => r.id);
  const view = useMemo(() => tableView(src, cols, st.q, st.sort, st.p, PAGE_SIZE), [src, cols, st.q, st.sort, st.p]);
  const vIds = view.rows.map((r) => r.id);
  const pick = sel ? selectedTableIds(sel.value, sel.mode, sIds) : [];
  const keys = sel ? new Set(pick.filter((id) => vIds.includes(id))) : undefined;
  useEffect(() => revoke, []);
  const exportCsv = () => {
    patch({ err: undefined });
    try {
      revoke();
      const url = (dl.current = URL.createObjectURL(new Blob(["\ufeff", buildTableCsv(cols, rows)], { type: "text/csv;charset=utf-8" })));
      const a = Object.assign(document.createElement("a"), { href: url, download: tableCsvFileName(caption) });
      document.body.append(a);
      try { a.click(); } finally { a.remove(); }
    } catch { patch({ err: t("导出失败，请重试", "Export failed. Please retry.") }); }
  };
  const [zhN, enN] = [caption || "数据表", caption || "data table"];
  const title = t(zhN, caption || "Data table");
  const paged = rows.length > PAGE_SIZE;
  const errEl = st.err && <p className="text-sm text-danger" role="alert">{st.err}</p>;
  const renderTable = (v: "primary" | "secondary") => {
    const eid = `${baseId}-${v}`;
    return (
      <div className={COL}>
        {paged && (
          <SearchField className="kulo-context-field" aria-label={t("筛选表格", "Filter table")} value={st.q} variant={v} onChange={(q) => patch({ q, p: 1 })} onKeyDown={(e) => {
            if (e.key !== "Enter" || isComposingKeyboardEvent(e)) return;
            e.preventDefault();
            e.stopPropagation();
          }}>
            <SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={t("筛选", "Filter")} /><SearchField.ClearButton className={CTRL} /></SearchField.Group>
          </SearchField>
        )}
        <Table className="min-w-0 max-w-full" variant="secondary"><Table.ScrollContainer>
          <Table.Content
            aria-label={title} sortDescriptor={st.sort} onSortChange={(sort) => patch({ sort, p: 1 })}
            selectionMode={sel?.mode ?? "none"} selectionBehavior="toggle" selectedKeys={keys}
            onSelectionChange={sel ? (n) => { if (!sel.isDisabled) sel.onChange(tableSelectionValue(n, sel.mode, sIds, vIds, sel.value)); } : undefined}
            disabledKeys={sel?.isDisabled ? vIds : undefined} disabledBehavior="selection"
            aria-invalid={sel?.error ? true : undefined} aria-describedby={sel?.error ? eid : undefined}
          >
            <Table.Header>
              {sel && (
                <Table.Column id="__kulo-selection" className="whitespace-nowrap" textValue={t("选择", "Select")}>
                  {sel.mode === "multiple" ? <SelCheck label={t("选择本页全部行", "Select all rows on this page")} disabled={sel.isDisabled || !view.rows.length} /> : <span>{t("选择", "Select")}</span>}
                </Table.Column>
              )}
              {cols.map((c, i) => <Table.Column key={c.key} id={c.key} isRowHeader={i === 0} allowsSorting className="whitespace-nowrap">{c.label}</Table.Column>)}
            </Table.Header>
            <Table.Body renderEmptyState={() => <span className="text-xs text-muted">{t("暂无数据", "No data")}</span>}>
              {view.rows.map((r) => {
                const f = dv(r.data[cols[0]!.key]);
                return (
                  <Table.Row key={r.id} id={r.id} textValue={f}>
                    {sel && <Table.Cell><SelCheck variant="secondary" label={t(`选择${f}`, `Select ${f}`)} disabled={sel.isDisabled} /></Table.Cell>}
                    {cols.map((c) => <Table.Cell key={c.key}>{dv(r.data[c.key])}</Table.Cell>)}
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer></Table>
        {sel?.error && <p id={eid} className="text-sm text-danger">{sel.error}</p>}
        {paged && (
          <Pagination size="sm" aria-label={t("表格分页", "Table pagination")}>
            <Pagination.Summary>{view.total} {t("项 · ", "items · ")}{view.page} / {view.pageCount}</Pagination.Summary>
            <Pagination.Content>
              <Pagination.Item><Pagination.Previous className={CTRL} isDisabled={view.page === 1} onPress={() => patch({ p: view.page - 1 })} aria-label={t("上一页", "Previous page")}><Pagination.PreviousIcon /></Pagination.Previous></Pagination.Item>
              <Pagination.Item><Pagination.Next className={CTRL} isDisabled={view.page === view.pageCount} onPress={() => patch({ p: view.page + 1 })} aria-label={t("下一页", "Next page")}><Pagination.NextIcon /></Pagination.Next></Pagination.Item>
            </Pagination.Content>
          </Pagination>
        )}
      </div>
    );
  };
  return (
    <div className={COL}>
      <div className={ROW}>
        {caption && <span className="text-sm text-muted">{caption}</span>}
        {pick.length > 0 && <span className="text-sm text-muted" role="status">{t("已选 ", "Selected ")}{pick.length}</span>}
        <div className="ms-auto flex items-center gap-2">
          <CtrlBtn aria-label={t(`导出${zhN} CSV`, `Export ${enN} as CSV`)} onPress={exportCsv}>{t("导出", "Export")}</CtrlBtn>
          <CtrlBtn aria-label={t(`展开${zhN}`, `Expand ${enN}`)} onPress={() => patch({ open: true })}>{t("展开", "Expand")}</CtrlBtn>
        </div>
      </div>
      {renderTable("primary")}
      {errEl}
      <AppModal open={st.open} onClose={() => patch({ open: false })} title={title} size="full" dialogClassName="kulo-genui-table-dialog" footer={<CtrlBtn variant="secondary" onPress={exportCsv}>{t("导出 CSV", "Export CSV")}</CtrlBtn>}>
        {st.open && renderTable("secondary")}{errEl}
      </AppModal>
    </div>
  );
}
export function DataChart({ type, data, label }: { type: "bar" | "line"; data: { label: string; value: number }[]; label?: string }) {
  const { t } = useI18n();
  const [raw, setRaw] = useState(false);
  const vals = data.map((d) => d.value);
  const [lo, hi] = [Math.min(0, ...vals), Math.max(1, ...vals)];
  const y = (v: number) => 12 + ((hi - v) / (hi - lo || 1)) * 126;
  const y0 = y(0);
  const step = 480 / Math.max(data.length, 1);
  const pts = data.map((d, i) => [step * (i + 0.5), y(d.value), d] as const);
  const title = label || t("图表", "Chart");
  return (
    <figure className={COL}>
      <figcaption className={ROW}>
        <span className="text-sm text-muted">{title}</span>
        <CtrlBtn onPress={() => setRaw((v) => !v)} aria-pressed={raw}>{raw ? t("查看图表", "View chart") : t("查看数据", "View data")}</CtrlBtn>
      </figcaption>
      {raw ? <DataTable columns={[{ key: "label", label: t("项目", "Item") }, { key: "value", label: t("数值", "Value") }]} rows={data} /> : (
        <>
          <svg viewBox="0 0 480 150" className="h-auto max-h-[180px] w-full text-accent" role="img" aria-label={title}>
            <title>{title}</title>
            <line x1="0" x2={480} y1={y0} y2={y0} stroke="var(--border)" strokeWidth="1" />
            {type === "line" && <polyline points={pts.map(([cx, cy]) => `${cx},${cy}`).join(" ")} fill="none" stroke="currentColor" strokeWidth="2.5" />}
            {pts.map(([cx, cy, d], i) => {
              const tip = <title>{`${d.label}：${d.value}`}</title>;
              return type === "bar"
                ? <rect key={i} x={cx - step * 0.28} y={Math.min(cy, y0)} width={step * 0.56} height={Math.max(1, Math.abs(cy - y0))} rx="3" fill="currentColor">{tip}</rect>
                : <circle key={i} cx={cx} cy={cy} r="3.5" fill="currentColor">{tip}</circle>;
            })}
          </svg>
          <div className="flex gap-1 text-xs text-muted" aria-hidden="true">
            {data.map((d, i) => <span key={i} className="min-w-0 flex-1 truncate text-center">{d.label}</span>)}
          </div>
        </>
      )}
    </figure>
  );
}
