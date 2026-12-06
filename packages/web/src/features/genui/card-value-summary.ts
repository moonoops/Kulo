import { getUiSpecFields, getUiTableRowIds, UI_COMPONENT_SCHEMAS, type UiCardSnapshot, type UiValue, type UiValues } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";
export const displayCardValue = (v: UiValue | undefined): string =>
  v == null || v === "" ? "—" : typeof v === "boolean" ? (v ? tr("是", "Yes") : tr("否", "No")) : Array.isArray(v) ? v.join("、") : String(v);
const dv = displayCardValue;
export function cardValueSummary(card: UiCardSnapshot, values: UiValues) {
  const fs = getUiSpecFields(card.spec);
  const els = Object.values(card.spec.elements);
  return Object.entries(values).map(([name, val]) => {
    const el = els.find((e) => e.props.field === name && (Array.isArray(e.props.options) || e.type === "Table"));
    let opts = el?.props.options as { value: string; label: string }[] | undefined;
    if (el?.type === "Table") {
      const t = UI_COMPONENT_SCHEMAS.Table.parse(el.props);
      const ids = getUiTableRowIds(t);
      opts = t.rows.map((r, i) => ({ value: ids[i]!, label: dv(r[t.columns[0]!.key]) }));
    }
    const lbl = (v: string) => opts?.find((o) => o.value === v)?.label || v;
    const display = Array.isArray(val) ? val.map(lbl).join("、") : typeof val === "string" ? lbl(val) : dv(val);
    return { name, label: fs.find((f) => f.name === name)?.label || name, display };
  });
}
export const cardAdjustmentDraft = (card: UiCardSnapshot, values: UiValues) =>
  [tr(`调整「${card.title}」`, `Adjust “${card.title}”`), ...cardValueSummary(card, values).map((r) => `${r.label}：${r.display}`)].join("\n");
