import { getUiSpecFields, getUiTableRowIds, UI_COMPONENT_SCHEMAS, type UiCardSnapshot, type UiValue, type UiValues } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";

export function displayCardValue(value: UiValue | undefined): string {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "boolean") return value ? tr("是", "Yes") : tr("否", "No");
  return Array.isArray(value) ? value.join("、") : String(value);
}

export function cardValueSummary(card: UiCardSnapshot, values: UiValues): Array<{ name: string; label: string; display: string }> {
  const fields = getUiSpecFields(card.spec);
  return Object.entries(values).map(([name, value]) => {
    const field = fields.find((item) => item.name === name);
    const el = Object.values(card.spec.elements).find(
      (item) => item.props.field === name && (Array.isArray(item.props.options) || item.type === "Table"),
    );
    let options = el?.props.options as { value: string; label: string }[] | undefined;
    if (el?.type === "Table") {
      const table = UI_COMPONENT_SCHEMAS.Table.parse(el.props);
      const ids = getUiTableRowIds(table);
      options = table.rows.map((row, i) => ({ value: ids[i]!, label: displayCardValue(row[table.columns[0]!.key]) }));
    }
    const labelOf = (v: string) => options?.find((o) => o.value === v)?.label || v;
    const display = Array.isArray(value) ? value.map(labelOf).join("、") : typeof value === "string" ? labelOf(value) : displayCardValue(value);
    return { name, label: field?.label || name, display };
  });
}

export function cardAdjustmentDraft(card: UiCardSnapshot, values: UiValues): string {
  const rows = cardValueSummary(card, values).map((row) => `${row.label}：${row.display}`);
  return [tr(`调整「${card.title}」`, `Adjust “${card.title}”`), ...rows].join("\n");
}
