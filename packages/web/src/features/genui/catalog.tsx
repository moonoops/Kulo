import { Children, createContext, useContext, useState, type ReactNode } from "react";
import { defineCatalog } from "@json-render/core";
import { defineRegistry } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import {
  Button, Card, Checkbox, CheckboxGroup, Chip, Disclosure, FieldError, Input, Label, ListBox,
  NumberField, Radio, RadioGroup, Select, Slider, Switch, Tabs, TextArea, TextField,
} from "@heroui/react";
import { UI_COMPONENT_SCHEMAS as SCHEMAS, type UiCardSnapshot, type UiValue, type UiValues } from "@kulo/protocol";
import { translate as t, useI18n } from "../../kulo-i18n";
import { displayCardValue as dv } from "./card-value-summary";
import { DataChart, DataTable } from "./data-views";

export type CardMediaProps = { assetId: string; alt?: string };
export type CardCodeProps = { code: string; language?: string; fileName?: string };
export interface CardRuntime {
  card: UiCardSnapshot; values: UiValues; errors: Record<string, string>; locked: boolean; actionDisabled: boolean; pendingActionId?: string;
  change: (field: string, value: UiValue) => void; act: (actionId: string) => void;
  renderMedia?: (props: CardMediaProps) => ReactNode; renderCode?: (props: CardCodeProps) => ReactNode;
}
export const CardRuntimeContext = createContext<CardRuntime | null>(null);
export function useCardRuntime(): CardRuntime {
  useI18n();
  const rt = useContext(CardRuntimeContext);
  if (!rt) throw new Error("Generated components require a card runtime");
  return rt;
}
const useRt = useCardRuntime;
const SLOTS = ["Card", "Stack", "Grid", "Tabs", "Disclosure"] as const;
type Slotted = (typeof SLOTS)[number];
const SLOT_SET = new Set<string>(SLOTS);
export const kuloUiCatalog = defineCatalog(schema, {
  components: Object.fromEntries(Object.entries(SCHEMAS).map(([k, props]) => [k, { props, description: k, ...(SLOT_SET.has(k) && { slots: ["default"] }) }])) as {
    [K in keyof typeof SCHEMAS]: { props: (typeof SCHEMAS)[K]; description: string } & (K extends Slotted ? { slots: ["default"] } : unknown);
  },
  actions: {},
});
export const WRAP_TEXT = "whitespace-pre-wrap wrap-anywhere";
const WFULL = "w-full min-w-0";
const CTRL = "kulo-genui-control";
const BETWEEN = "flex items-center justify-between gap-3";
const TGL = "flex items-center gap-2 min-h-[var(--kulo-control-height)]";
function useField(p: { field: string; required?: boolean }, ro = false) {
  const rt = useRt();
  const err = rt.errors[p.field];
  return [rt.values[p.field], (v: UiValue) => rt.change(p.field, v), {
    name: p.field, className: WFULL, isRequired: p.required, isInvalid: !!err, validationBehavior: "aria" as const,
    ...(ro ? { isReadOnly: rt.locked } : { isDisabled: rt.locked }),
  }, err, rt.locked] as const;
}
const GenDisc = ({ ttl, open, flush, on, children }: { ttl: string; open?: boolean; flush?: boolean; on?: (e: boolean) => void; children: ReactNode }) => (
  <Disclosure className="min-w-0" defaultExpanded={open} onExpandedChange={on}>
    <Disclosure.Heading><Button slot="trigger" variant="ghost" size="sm" className={`${BETWEEN} w-full text-start`}><span className="min-w-0 whitespace-normal break-words">{ttl}</span><Disclosure.Indicator /></Button></Disclosure.Heading>
    <Disclosure.Content className={flush ? "kulo-genui-panel" : undefined}><Disclosure.Body className="min-w-0">{children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);
const Toggle = ({ s, field, label }: { s?: boolean; field: string; label: string }) => {
  const [v, set, , , lk] = useField({ field });
  const C = (s ? Switch : Checkbox) as typeof Checkbox;
  return <C name={field} isSelected={v === true} onChange={set} isDisabled={lk}><C.Content className={TGL}><C.Control>{s ? <Switch.Thumb /> : <Checkbox.Indicator />}</C.Control>{label}</C.Content></C>;
};
type Reg = Parameters<typeof defineRegistry<typeof kuloUiCatalog>>[1]["components"];
const components: Reg = {
  Card: ({ props: p, children: ch }) => {
    const ttl = p.title !== useRt().card.title ? p.title : undefined;
    if (!ttl && !p.description) return Children.count(ch) > 1 ? <div className="kulo-genui-stack">{ch}</div> : <>{ch}</>;
    return (
      <Card variant="transparent" className="kulo-genui-section gap-2 rounded-none p-0">
        <Card.Header className="gap-1 p-0">{ttl && <Card.Title className="text-sm">{ttl}</Card.Title>}{p.description && <Card.Description className="text-xs">{p.description}</Card.Description>}</Card.Header>
        <Card.Content className="min-w-0 gap-4 p-0">{ch}</Card.Content>
      </Card>
    );
  },
  Stack: ({ props: p, children: ch }) => <div className="kulo-genui-stack" data-gap={p.gap}>{ch}</div>,
  Grid: ({ props: p, children: ch }) => <div className={`grid min-w-0 gap-4 max-[480px]:grid-cols-1 ${p.columns === 1 ? "grid-cols-1" : p.columns === 3 ? "grid-cols-3" : "grid-cols-2"}`}>{ch}</div>,
  Text: ({ props: p }) => {
    const { values } = useRt();
    return <p className={`${WRAP_TEXT} ${p.tone === "muted" ? "text-muted" : ""} ${p.size === "sm" ? "text-xs" : p.size === "lg" ? "text-lg" : "text-sm"}`}>{p.field ? dv(values[p.field]) : p.text}</p>;
  },
  Metric: ({ props: p }) => {
    const { values } = useRt();
    return (
      <div className="grid min-w-0 gap-1">
        <span className="text-sm text-muted">{p.label}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">{dv(p.field ? values[p.field] : p.value)}{p.unit && <span className="ms-1 text-xs font-normal tracking-normal text-muted">{p.unit}</span>}</span>
      </div>
    );
  },
  Chip: ({ props: p }) => <Chip size="sm" variant={p.variant} color={p.tone}><Chip.Label>{p.text}</Chip.Label></Chip>,
  Table: ({ props: p }) => {
    const rt = useRt();
    const f = p.field;
    return <DataTable {...p} selection={f ? { mode: p.selectionMode ?? "single", value: rt.values[f], onChange: (v) => rt.change(f, v), isDisabled: rt.locked, error: rt.errors[f] } : undefined} />;
  },
  Choice: ({ props: p }) => {
    const [val, set, b, err] = useField(p);
    const [Group, Item] = p.multiple ? [CheckboxGroup, Checkbox] : [RadioGroup, Radio];
    const v = p.multiple ? (Array.isArray(val) ? val : []) : (typeof val === "string" ? val : "");
    return (
      <Group {...b} className="flex w-full flex-col gap-2" aria-label={p.label || t("选择方案", "Choose an option")} value={v as never} onChange={set as never}>
        {p.label && <Label>{p.label}</Label>}
        {p.options.map((o) => (
          <Item key={o.value} value={o.value} className="kulo-genui-option">
            <Item.Content className="flex min-h-11 w-full items-center gap-2 px-3 py-2">
              <Item.Control><Item.Indicator /></Item.Control>
              <span className="flex min-w-0 flex-col gap-1"><span className="text-sm font-medium">{o.label}</span>{o.description && <span className="text-xs text-muted">{o.description}</span>}</span>
            </Item.Content>
          </Item>
        ))}
        <FieldError>{err}</FieldError>
      </Group>
    );
  },
  TextField: ({ props: p }) => {
    const [v, set, b, err] = useField(p, true);
    return (
      <TextField variant="primary" {...b} value={typeof v === "string" ? v : ""} onChange={set}>
        <Label>{p.label}</Label>
        {p.multiline ? <TextArea className="scrollbar" placeholder={p.placeholder} maxLength={p.maxLength} /> : <Input placeholder={p.placeholder} maxLength={p.maxLength} />}
        <FieldError>{err}</FieldError>
      </TextField>
    );
  },
  NumberField: ({ props: p }) => {
    const [v, set, b, err] = useField(p);
    return (
      <NumberField variant="primary" {...b} value={typeof v === "number" ? v : NaN} onChange={(n) => set(Number.isFinite(n) ? n : null)} minValue={p.min} maxValue={p.max} step={p.step}>
        <Label>{p.label}</Label>
        <NumberField.Group>
          <NumberField.DecrementButton className={CTRL} aria-label={t(`减少${p.label}`, `Decrease ${p.label}`)} />
          <NumberField.Input />
          <NumberField.IncrementButton className={CTRL} aria-label={t(`增加${p.label}`, `Increase ${p.label}`)} />
        </NumberField.Group>
        <FieldError>{err}</FieldError>
      </NumberField>
    );
  },
  Select: ({ props: p }) => {
    const [v, set, b, err] = useField(p);
    return (
      <Select variant="primary" {...b} value={typeof v === "string" ? v : null} onChange={(n) => set(n != null ? String(n) : null)}>
        <Label>{p.label}</Label>
        <Select.Trigger className={CTRL}><Select.Value /><Select.Indicator /></Select.Trigger>
        <Select.Popover><ListBox>{p.options.map((o) => <ListBox.Item key={o.value} id={o.value} textValue={o.label}>{o.label}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></Select.Popover>
        <FieldError>{err}</FieldError>
      </Select>
    );
  },
  Slider: ({ props: p }) => {
    const [v, set, , , lk] = useField(p);
    const min = p.min ?? 0;
    return (
      <Slider className={WFULL} value={typeof v === "number" ? v : min} onChange={(n) => set(Array.isArray(n) ? (n[0] ?? 0) : n)} minValue={min} maxValue={p.max ?? 100} step={p.step ?? 1} isDisabled={lk}>
        <div className={BETWEEN}><Label>{p.label}</Label><Slider.Output />{p.unit && <span>{p.unit}</span>}</div>
        <Slider.Track><Slider.Fill /><Slider.Thumb name={p.field} /></Slider.Track>
      </Slider>
    );
  },
  Switch: ({ props: p }) => <Toggle s {...p} />,
  Checkbox: ({ props: p }) => <Toggle {...p} />,
  Button: ({ props: p }) => {
    const rt = useRt();
    const act = rt.card.actions.find((a) => a.id === p.actionId);
    if (!act) return null;
    return <Button type="button" className="self-start" variant={p.variant ?? (act.kind === "cancel" ? "secondary" : "primary")} isDisabled={rt.actionDisabled} isPending={rt.pendingActionId === act.id} onPress={() => rt.act(act.id)}>{p.label || act.label}</Button>;
  },
  Tabs: ({ props: p, children: ch }) => {
    useI18n();
    const panels = Children.toArray(ch);
    return (
      <Tabs className="min-w-0" variant="secondary" defaultSelectedKey={p.tabs[0]?.id}>
        <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
          <Tabs.List aria-label={t("内容分组", "Content groups")} className="w-max">
            {p.tabs.map((tb) => <Tabs.Tab key={tb.id} id={tb.id} className="kulo-genui-control w-auto shrink-0 whitespace-nowrap">{tb.label}<Tabs.Indicator /></Tabs.Tab>)}
          </Tabs.List>
        </Tabs.ListContainer>
        {p.tabs.map((tb, i) => <Tabs.Panel key={tb.id} id={tb.id}>{panels[i]}</Tabs.Panel>)}
      </Tabs>
    );
  },
  Disclosure: ({ props: p, children: ch }) => <GenDisc ttl={p.title} open={p.defaultExpanded}>{ch}</GenDisc>,
  Chart: ({ props: p }) => <DataChart {...p} />,
  Media: ({ props: p }) => useRt().renderMedia?.(p) ?? <p className={`${WRAP_TEXT} text-sm text-muted`}>{p.alt || t("媒体暂不可用", "Media temporarily unavailable")}</p>,
  Code: ({ props: p }) => {
    const rt = useRt();
    const [open, setOpen] = useState(false);
    return (
      <GenDisc ttl={p.fileName || t("查看代码", "View code")} flush on={(e) => { if (e) setOpen(true); }}>
        {open && (rt.renderCode?.(p) ?? <pre className="scrollbar max-h-[360px] overflow-auto rounded-xl border border-border bg-surface p-3 text-sm whitespace-pre"><code>{p.code}</code></pre>)}
      </GenDisc>
    );
  },
};
export const { registry: kuloUiRegistry } = defineRegistry(kuloUiCatalog, { components });
