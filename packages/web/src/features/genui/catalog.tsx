import { Children, createContext, useContext, useState, type ReactNode } from "react";
import { defineCatalog } from "@json-render/core";
import { defineRegistry } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import {
  Button, Card, Checkbox, CheckboxGroup, Chip, Disclosure, FieldError, Input, Label, ListBox,
  NumberField, Radio, RadioGroup, Select, Slider, Switch, Tabs, TextArea, TextField,
} from "@heroui/react";
import { UI_COMPONENT_SCHEMAS, type UiCardSnapshot, type UiValue, type UiValues } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { displayCardValue } from "./card-value-summary";
import { DataChart, DataTable } from "./data-views";

export type CardMediaProps = { assetId: string; alt?: string };
export type CardCodeProps = { code: string; language?: string; fileName?: string };
export interface CardRuntime {
  card: UiCardSnapshot; values: UiValues; errors: Record<string, string>; locked: boolean;
  actionDisabled: boolean; pendingActionId?: string;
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

const SLOTTED = new Set(["Card", "Stack", "Grid", "Tabs", "Disclosure"]);
export const kuloUiCatalog = defineCatalog(schema, {
  components: Object.fromEntries(
    Object.entries(UI_COMPONENT_SCHEMAS).map(([name, props]) => [name, SLOTTED.has(name) ? { props, slots: ["default"], description: name } : { props, description: name }]),
  ) as { [K in keyof typeof UI_COMPONENT_SCHEMAS]: K extends "Card" | "Stack" | "Grid" | "Tabs" | "Disclosure" ? { props: (typeof UI_COMPONENT_SCHEMAS)[K]; slots: ["default"]; description: string } : { props: (typeof UI_COMPONENT_SCHEMAS)[K]; description: string } },
  actions: {},
});

const ChoiceOptionText = ({ label, description }: { label: string; description?: string }) => (
  <span className="flex min-w-0 flex-col gap-1">
    <span className="text-sm font-medium">{label}</span>
    {description && <span className="text-xs text-muted">{description}</span>}
  </span>
);

const GenDisclosure = (p: { title: string; defaultExpanded?: boolean; className?: string; contentClass?: string; bodyClass?: string; onExpandedChange?: (exp: boolean) => void; children: ReactNode }) => (
  <Disclosure className={p.className} defaultExpanded={p.defaultExpanded} onExpandedChange={p.onExpandedChange}>
    <Disclosure.Heading>
      <Button slot="trigger" variant="ghost" size="sm" className="kulo-genui-disclosure-trigger">
        <span className="min-w-0 whitespace-normal break-words">{p.title}</span><Disclosure.Indicator />
      </Button>
    </Disclosure.Heading>
    <Disclosure.Content className={p.contentClass}><Disclosure.Body className={p.bodyClass}>{p.children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);

export const { registry: kuloUiRegistry } = defineRegistry(kuloUiCatalog, {
  components: {
    Card: ({ props, children }) => {
      const title = props.title !== useCardRuntime().card.title ? props.title : undefined;
      if (!title && !props.description) return Children.count(children) > 1 ? <div className="kulo-genui-stack">{children}</div> : <>{children}</>;
      return (
        <Card variant="transparent" className="kulo-genui-section">
          <Card.Header className="gap-1 p-0">{title && <Card.Title className="text-sm">{title}</Card.Title>}{props.description && <Card.Description className="text-xs">{props.description}</Card.Description>}</Card.Header>
          <Card.Content className="kulo-genui-section-content">{children}</Card.Content>
        </Card>
      );
    },
    Stack: ({ props, children }) => <div className="kulo-genui-stack" data-gap={props.gap}>{children}</div>,
    Grid: ({ props, children }) => <div className="kulo-genui-grid" data-columns={props.columns}>{children}</div>,
    Text: ({ props }) => <p className="kulo-genui-text" data-tone={props.tone} data-size={props.size}>{props.field ? displayCardValue(useCardRuntime().values[props.field]) : props.text}</p>,
    Metric: ({ props }) => (
      <div className="grid min-w-0 gap-1">
        <span className="text-sm text-muted">{props.label}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">
          {displayCardValue(props.field ? useCardRuntime().values[props.field] : props.value)}
          {props.unit && <span className="ms-1 text-xs font-normal tracking-normal text-muted">{props.unit}</span>}
        </span>
      </div>
    ),
    Chip: ({ props }) => <Chip size="sm" variant={props.variant} color={props.tone}><Chip.Label>{props.text}</Chip.Label></Chip>,
    Table: ({ props }) => {
      const rt = useCardRuntime();
      return <DataTable {...props} selection={props.field ? { mode: props.selectionMode ?? "single", value: rt.values[props.field], onChange: (v) => rt.change(props.field!, v), isDisabled: rt.locked, error: rt.errors[props.field] } : undefined} />;
    },
    Choice: ({ props }) => {
      useI18n();
      const rt = useCardRuntime();
      const val = rt.values[props.field];
      const err = rt.errors[props.field];
      const common = { className: "flex w-full flex-col gap-2", name: props.field, isDisabled: rt.locked, isRequired: props.required, isInvalid: !!err, validationBehavior: "aria" as const, "aria-label": props.label || tr("选择方案", "Choose an option") };
      return props.multiple ? (
        <CheckboxGroup {...common} value={Array.isArray(val) ? val : []} onChange={(n) => rt.change(props.field, n)}>
          {props.label && <Label>{props.label}</Label>}
          {props.options.map((o) => <Checkbox key={o.value} value={o.value} className="kulo-genui-option"><Checkbox.Content className="kulo-genui-option-content"><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><ChoiceOptionText label={o.label} description={o.description} /></Checkbox.Content></Checkbox>)}
          <FieldError>{err}</FieldError>
        </CheckboxGroup>
      ) : (
        <RadioGroup {...common} value={typeof val === "string" ? val : ""} onChange={(n) => rt.change(props.field, n)}>
          {props.label && <Label>{props.label}</Label>}
          {props.options.map((o) => <Radio key={o.value} value={o.value} className="kulo-genui-option"><Radio.Content className="kulo-genui-option-content"><Radio.Control><Radio.Indicator /></Radio.Control><ChoiceOptionText label={o.label} description={o.description} /></Radio.Content></Radio>)}
          <FieldError>{err}</FieldError>
        </RadioGroup>
      );
    },
    TextField: ({ props }) => {
      const rt = useCardRuntime();
      const val = rt.values[props.field];
      return (
        <TextField variant="primary" className="w-full min-w-0" name={props.field} value={typeof val === "string" ? val : ""} onChange={(n) => rt.change(props.field, n)} isReadOnly={rt.locked} isRequired={props.required} isInvalid={!!rt.errors[props.field]} validationBehavior="aria">
          <Label>{props.label}</Label>
          {props.multiline ? <TextArea className="scrollbar" placeholder={props.placeholder} maxLength={props.maxLength} /> : <Input placeholder={props.placeholder} maxLength={props.maxLength} />}
          <FieldError>{rt.errors[props.field]}</FieldError>
        </TextField>
      );
    },
    NumberField: ({ props }) => {
      useI18n();
      const rt = useCardRuntime();
      const val = rt.values[props.field];
      return (
        <NumberField variant="primary" className="w-full min-w-0" name={props.field} value={typeof val === "number" ? val : NaN} onChange={(n) => rt.change(props.field, Number.isFinite(n) ? n : null)} minValue={props.min} maxValue={props.max} step={props.step} isDisabled={rt.locked} isRequired={props.required} isInvalid={!!rt.errors[props.field]} validationBehavior="aria">
          <Label>{props.label}</Label>
          <NumberField.Group>
            <NumberField.DecrementButton className="kulo-genui-control" aria-label={tr(`减少${props.label}`, `Decrease ${props.label}`)} />
            <NumberField.Input />
            <NumberField.IncrementButton className="kulo-genui-control" aria-label={tr(`增加${props.label}`, `Increase ${props.label}`)} />
          </NumberField.Group>
          <FieldError>{rt.errors[props.field]}</FieldError>
        </NumberField>
      );
    },
    Select: ({ props }) => {
      const rt = useCardRuntime();
      const val = rt.values[props.field];
      return (
        <Select variant="primary" className="w-full min-w-0" name={props.field} value={typeof val === "string" ? val : null} onChange={(n) => rt.change(props.field, typeof n === "string" || typeof n === "number" ? String(n) : null)} isDisabled={rt.locked} isRequired={props.required} isInvalid={!!rt.errors[props.field]} validationBehavior="aria">
          <Label>{props.label}</Label>
          <Select.Trigger className="kulo-genui-control"><Select.Value /><Select.Indicator /></Select.Trigger>
          <Select.Popover><ListBox>{props.options.map((o) => <ListBox.Item key={o.value} id={o.value} textValue={o.label}>{o.label}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></Select.Popover>
          <FieldError>{rt.errors[props.field]}</FieldError>
        </Select>
      );
    },
    Slider: ({ props }) => {
      const rt = useCardRuntime();
      const val = rt.values[props.field];
      return (
        <Slider className="w-full min-w-0" value={typeof val === "number" ? val : (props.min ?? 0)} onChange={(n) => rt.change(props.field, Array.isArray(n) ? (n[0] ?? 0) : n)} minValue={props.min ?? 0} maxValue={props.max ?? 100} step={props.step ?? 1} isDisabled={rt.locked}>
          <div className="flex items-center justify-between gap-3"><Label>{props.label}</Label><Slider.Output />{props.unit && <span>{props.unit}</span>}</div>
          <Slider.Track><Slider.Fill /><Slider.Thumb name={props.field} /></Slider.Track>
        </Slider>
      );
    },
    Switch: ({ props }) => {
      const rt = useCardRuntime();
      return <Switch name={props.field} isSelected={rt.values[props.field] === true} onChange={(v) => rt.change(props.field, v)} isDisabled={rt.locked}><Switch.Content className="kulo-genui-toggle-content"><Switch.Control><Switch.Thumb /></Switch.Control>{props.label}</Switch.Content></Switch>;
    },
    Checkbox: ({ props }) => {
      const rt = useCardRuntime();
      return <Checkbox name={props.field} isSelected={rt.values[props.field] === true} onChange={(v) => rt.change(props.field, v)} isDisabled={rt.locked}><Checkbox.Content className="kulo-genui-toggle-content"><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>{props.label}</Checkbox.Content></Checkbox>;
    },
    Button: ({ props }) => {
      const rt = useCardRuntime();
      const action = rt.card.actions.find((a) => a.id === props.actionId);
      if (!action) return null;
      return <Button type="button" className="self-start" variant={props.variant ?? (action.kind === "cancel" ? "secondary" : "primary")} isDisabled={rt.actionDisabled} isPending={rt.pendingActionId === action.id} onPress={() => rt.act(action.id)}>{props.label || action.label}</Button>;
    },
    Tabs: ({ props, children }) => {
      useI18n();
      const panels = Children.toArray(children);
      return (
        <Tabs className="min-w-0" variant="secondary" defaultSelectedKey={props.tabs[0]?.id}>
          <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
            <Tabs.List aria-label={tr("内容分组", "Content groups")} className="w-max">
              {props.tabs.map((tab) => <Tabs.Tab key={tab.id} id={tab.id} className="kulo-genui-control w-auto shrink-0 whitespace-nowrap">{tab.label}<Tabs.Indicator /></Tabs.Tab>)}
            </Tabs.List>
          </Tabs.ListContainer>
          {props.tabs.map((tab, i) => <Tabs.Panel key={tab.id} id={tab.id}>{panels[i]}</Tabs.Panel>)}
        </Tabs>
      );
    },
    Disclosure: ({ props, children }) => <GenDisclosure title={props.title} defaultExpanded={props.defaultExpanded}>{children}</GenDisclosure>,
    Chart: ({ props }) => <DataChart {...props} />,
    Media: ({ props }) => {
      useI18n();
      return useCardRuntime().renderMedia?.(props) ?? <p className="kulo-genui-fallback">{props.alt || tr("媒体暂不可用", "Media temporarily unavailable")}</p>;
    },
    Code: ({ props }) => {
      useI18n();
      const rt = useCardRuntime();
      const [opened, setOpened] = useState(false);
      return (
        <GenDisclosure title={props.fileName || tr("查看代码", "View code")} className="min-w-0" contentClass="kulo-genui-panel" bodyClass="min-w-0 p-0" onExpandedChange={(e) => { if (e) setOpened(true); }}>
          {opened && (rt.renderCode?.(props) ?? <pre className="kulo-genui-code-fallback"><code>{props.code}</code></pre>)}
        </GenDisclosure>
      );
    },
  },
});
