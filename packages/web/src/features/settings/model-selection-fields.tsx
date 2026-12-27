import type { ReactNode, Ref } from "react";
import { Avatar, Button, Card, ComboBox, Disclosure, Dropdown, Input, Label, ListBox, Popover, Select, Separator, Tabs } from "@heroui/react";
import type { ProviderModelItem, ThinkingEffort } from "@kulo/protocol";
import { SelectField } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { KuloIconName } from "../../kulo-icons";
import { modelEffortOptions, type ProviderModelGroup } from "./settings-helpers";
import { distinctLabels } from "./option-labels";

const ROLE_ICONS: Readonly<Record<string, KuloIconName>> = {
  scout: "search", architect: "psychology", coder: "task-alt", checker: "shield", designer: "palette", writer: "edit",
};

function RoleAvatar({ roleId, label, size = "md", quiet = false }: {
  roleId?: string; label: string; size?: "sm" | "md" | "lg"; quiet?: boolean;
}) {
  const iconName = roleId ? ROLE_ICONS[roleId] : undefined;
  if (quiet && iconName) return <span className="flex size-8 shrink-0 items-center justify-center text-foreground" aria-label={label}><KuloIcon name={iconName} size={22} /></span>;
  const fallbackChar = [...(label.trim() || roleId || "W")][0]?.toUpperCase() ?? "W";
  return (
    <Avatar size={size} variant="soft" color={quiet ? "default" : "accent"} className="shrink-0">
      <Avatar.Fallback aria-label={label}>
        {iconName ? <KuloIcon name={iconName} size={size === "sm" ? 15 : size === "lg" ? 22 : 18} /> : <span className="text-xs font-semibold">{fallbackChar}</span>}
      </Avatar.Fallback>
    </Avatar>
  );
}

const UNSELECTED = "__unselected__";
type FieldLayout3 = "settings" | "form" | "compact";

export const ActionCard = ({ title, ariaLabel = title, footer, children }: {
  title: string; ariaLabel?: string; footer?: ReactNode; children: ReactNode;
}) => (
  <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-4" aria-label={ariaLabel}>
    <Card.Header><Card.Title className="text-sm">{title}</Card.Title></Card.Header>
    <Card.Content className="flex min-w-0 flex-col gap-3">{children}</Card.Content>
    {footer && <Card.Footer className="flex-wrap justify-end gap-2">{footer}</Card.Footer>}
  </Card>
);

export const HelpTip = ({ label, text, inSwitch = false }: { label: string; text: string; inSwitch?: boolean }) => (
  <Popover>
    <Button type="button" slot={inSwitch ? null : undefined} isIconOnly size="sm" variant="ghost" aria-label={label}>
      <KuloIcon name="help" size={14} />
    </Button>
    <Popover.Content placement="top" className="max-w-[min(320px,calc(100vw-24px))] motion-reduce:animate-none">
      <Popover.Dialog aria-label={label} className="text-sm outline-none">{text}</Popover.Dialog>
    </Popover.Content>
  </Popover>
);

export function TabStrip<T extends string>({
  ariaLabel, selectedKey, defaultSelectedKey, onChange, items, size = "md",
  rootClass = "min-w-0", panelClass = "pt-3", forceMount = false, beforePanels, children,
}: {
  ariaLabel: string; selectedKey?: T; defaultSelectedKey?: T; onChange?: (k: T) => void;
  items: ReadonlyArray<{ id: T; label: ReactNode; content?: ReactNode; disabled?: boolean }>;
  size?: "xs" | "sm" | "md"; rootClass?: string; panelClass?: string; forceMount?: boolean;
  beforePanels?: ReactNode; children?: ReactNode;
}) {
  return (
    <Tabs
      selectedKey={selectedKey} defaultSelectedKey={defaultSelectedKey}
      onSelectionChange={onChange ? (k) => onChange(String(k) as T) : undefined} className={rootClass}
    >
      <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
        <Tabs.List aria-label={ariaLabel} className="w-max">
          {items.map((i) => (
            <Tabs.Tab
              key={i.id} id={i.id} isDisabled={i.disabled}
              className={size === "xs"
                ? "w-auto shrink-0 whitespace-nowrap px-2.5 text-xs"
                : size === "sm"
                  ? "w-auto shrink-0 whitespace-nowrap px-3 text-xs"
                  : "w-auto shrink-0 whitespace-nowrap px-3"}
            >
              {i.label}<Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      {beforePanels}
      {items.map((i) => i.content !== undefined && (
        <Tabs.Panel key={i.id} id={i.id} shouldForceMount={forceMount || undefined} className={panelClass}>{i.content}</Tabs.Panel>
      ))}
      {children}
    </Tabs>
  );
}

export const ActionMenu = ({ ariaLabel, trigger, items, onAction, disabled, icon = "more-vert" }: {
  ariaLabel: string; trigger?: ReactNode; disabled?: boolean; icon?: "more" | "more-vert";
  items: ReadonlyArray<{ id: string; label: string; disabled?: boolean; separatorBefore?: boolean }>; onAction: (id: string) => void;
}) => (
  <Dropdown>
    {trigger ?? (
      <Button isIconOnly size="sm" variant="ghost" aria-label={ariaLabel} isDisabled={disabled}>
        <KuloIcon name={icon} size={18} />
      </Button>
    )}
    <Dropdown.Popover placement="bottom end">
      <Dropdown.Menu aria-label={ariaLabel} onAction={(k) => onAction(String(k))}>
        {items.flatMap((i) => [
          ...(i.separatorBefore ? [<Separator key={`sep-${i.id}`} />] : []),
          <Dropdown.Item key={i.id} id={i.id} textValue={i.label} isDisabled={i.disabled}><Label>{i.label}</Label></Dropdown.Item>,
        ])}
      </Dropdown.Menu>
    </Dropdown.Popover>
  </Dropdown>
);

export const ExpandableRow = ({
  open, onOpenChange, rowRef, busy, rowClass, headWrapClass, avatarId, avatarLabel,
  title, titleTip, badges, subtitle, controls, bodyClass = "kulo-list-editor", children,
}: {
  open: boolean; onOpenChange: (open: boolean) => void; rowRef?: Ref<HTMLDivElement>; busy?: boolean;
  rowClass?: string; headWrapClass?: string; avatarId: string; avatarLabel: string; title: string;
  titleTip?: string; badges?: ReactNode; subtitle?: string; controls: ReactNode; bodyClass?: string; children: ReactNode;
}) => {
  const head = (
    <>
      <RoleAvatar roleId={avatarId} label={avatarLabel} size="sm" quiet />
      <Disclosure.Heading className="min-w-0 flex-1">
        <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl py-1 text-left">
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5" title={titleTip}><strong className="kulo-item-title">{title}</strong>{badges}</span>
            {subtitle && <span className="kulo-item-description mt-0.5 block truncate">{subtitle}</span>}
          </span>
          <Disclosure.Indicator className="shrink-0 text-muted" />
        </Disclosure.Trigger>
      </Disclosure.Heading>
    </>
  );
  return (
    <Disclosure isExpanded={open} onExpandedChange={onOpenChange} className="flex min-w-0 flex-col">
      <div className={rowClass ? `kulo-settings-list-row ${rowClass}` : "kulo-settings-list-row"} ref={rowRef} aria-busy={busy || undefined}>
        {headWrapClass ? <div className={headWrapClass}>{head}</div> : head}{controls}
      </div>
      <Disclosure.Content><Disclosure.Body className={bodyClass}>{children}</Disclosure.Body></Disclosure.Content>
    </Disclosure>
  );
};

export function ProviderSelect({
  label, ariaLabel, value, fallbackText, placeholder, options, isDisabled = false, layout = "settings", onChange,
}: {
  label?: string; ariaLabel: string; value: string | null; fallbackText?: string; placeholder: string;
  options: ReadonlyArray<{ value: string; label: string }>; isDisabled?: boolean;
  layout?: FieldLayout3; onChange: (key: string | null) => void;
}) {
  const { t } = useI18n();
  const fieldClass = layout === "settings" ? "kulo-settings-row" : layout === "compact" ? "kulo-compact-row" : "kulo-form-field";
  return (
    <Select aria-label={ariaLabel} variant="secondary" fullWidth className={fieldClass}
      placeholder={placeholder} value={value} isDisabled={isDisabled} onChange={(k) => onChange(k === null ? null : String(k))}>
      <Label className="text-sm font-normal text-foreground">{label ?? t("供应商", "Provider")}</Label>
      <Select.Trigger>
        <Select.Value className="truncate">{value === null && fallbackText ? fallbackText : undefined}</Select.Value>
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover className="motion-reduce:animate-none">
        <ListBox>{options.map((i) => (
          <ListBox.Item key={i.value} id={i.value} textValue={i.label}>
            <span className="min-w-0 whitespace-normal break-words">{i.label}</span><ListBox.ItemIndicator />
          </ListBox.Item>
        ))}</ListBox>
      </Select.Popover>
    </Select>
  );
}

export function ModelComboBox({
  providerKey, ariaLabel, triggerLabel, models, selectedId, activeId, placeholder,
  layout = "settings", isDisabled = false, onSelect,
}: {
  providerKey: string; ariaLabel: string; triggerLabel: string; models: readonly ProviderModelItem[];
  selectedId: string | null; activeId: string; placeholder: string;
  layout?: FieldLayout3; isDisabled?: boolean; onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const fieldClass = layout === "settings" ? "kulo-settings-row" : layout === "compact" ? "kulo-compact-row" : "kulo-form-field";
  const names = distinctLabels(models, m => m.name || m.id, m => m.id);
  const searchable = new Map(models.map(m => [names.get(m.id)!, `${m.name ?? ""} ${m.id}`.toLocaleLowerCase()]));
  return (
    <ComboBox key={providerKey} aria-label={ariaLabel} selectedKey={selectedId} variant="secondary" fullWidth
      menuTrigger="focus" className={fieldClass} isDisabled={isDisabled}
      defaultFilter={(label, query) => query.toLocaleLowerCase().trim().split(/\s+/).every(term => searchable.get(label)?.includes(term))}
      onSelectionChange={(k) => { if (k !== null && models.some((m) => m.id === String(k))) onSelect(String(k)); }}>
      <Label className="text-sm font-normal text-foreground">{t("模型", "Model")}</Label>
      <ComboBox.InputGroup>
        <Input title={activeId || undefined} placeholder={placeholder} />
        <ComboBox.Trigger aria-label={triggerLabel} />
      </ComboBox.InputGroup>
      <ComboBox.Popover className="motion-reduce:animate-none">
        <ListBox renderEmptyState={() => <span className="p-3 text-sm text-muted">{t("无匹配模型", "No matching models")}</span>}>
          {models.map(i => {
            const label = names.get(i.id)!;
            return (
              <ListBox.Item key={i.id} id={i.id} textValue={label}>
                <span className="flex min-w-0 flex-col whitespace-normal break-all">
                  <span>{label}</span>
                  {label !== i.id && label === i.name && <span className="kulo-item-description">{i.id}</span>}
                </span>
                <ListBox.ItemIndicator />
              </ListBox.Item>
            );
          })}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}

export function ModelSelectionFields({
  groups, providerId, missingSource, modelId, thinkingLevel, onProviderChange, onModelChange, onThinkingChange,
  isDisabled = false, isLoading = false, defaults = false, allowClear = true, layout = "form",
}: {
  groups: ProviderModelGroup[]; providerId: string; missingSource?: string; modelId: string; thinkingLevel: ThinkingEffort;
  onProviderChange: (provider: string) => void; onModelChange: (model: string) => void;
  onThinkingChange: (effort: ThinkingEffort) => void;
  isDisabled?: boolean; isLoading?: boolean; defaults?: boolean; allowClear?: boolean; layout?: FieldLayout3;
}) {
  const { t } = useI18n();
  const group = groups.find((i) => i.providerId === providerId);
  const models = group?.models ?? [];
  const model = models.find((i) => i.id === modelId);
  const efforts = modelEffortOptions(model);
  const prefix = defaults ? t("默认", "Default ") : "";
  const hasApps = Boolean(missingSource) || groups.some(g => g.providerId.startsWith("client:"));
  const unavailable = providerId === "kulo-gateway" ? t("兼容网关", "Compatible gateway") : providerId;
  const placeholder = missingSource ? modelId : modelId && !model ? t(`${modelId}（未添加）`, `${modelId} (not added)`)
    : group && !models.length ? t("暂无已添加模型", "No models added") : t("未选择", "Not selected");

  return (
    <>
      <ProviderSelect
        label={hasApps ? t("来源", "Source") : undefined}
        ariaLabel={hasApps ? t(`${prefix}模型来源`, `${prefix}model source`) : t(`${prefix}供应商`, `${prefix}provider`)} layout={layout}
        placeholder={isLoading ? t("加载中…", "Loading…") : t("未选择", "Not selected")}
        value={group ? providerId : null} fallbackText={missingSource ?? (providerId ? unavailable : undefined)} isDisabled={isDisabled || isLoading}
        options={[...(allowClear ? [{ value: UNSELECTED, label: t("未选择", "Not selected") }] : []), ...groups.map((i) => ({ value: i.providerId, label: i.accountLabel ? `${i.label} (${i.accountLabel})` : i.label }))]}
        onChange={(k) => {
          const next = k === UNSELECTED || k === null ? "" : k;
          if (next !== providerId || (missingSource && k === UNSELECTED)) onProviderChange(next);
        }}
      />
      <ModelComboBox
        providerKey={providerId} ariaLabel={t(`${prefix}模型`, `${prefix}model`)}
        triggerLabel={t(`展开${prefix}模型列表`, `Open ${prefix}model list`)} models={models}
        selectedId={model?.id ?? null} activeId={modelId} placeholder={placeholder} layout={layout}
        isDisabled={isDisabled || !group || !models.length} onSelect={(id) => { if (id !== modelId) onModelChange(id); }}
      />
      <SelectField
        label={t("思考强度", "Thinking effort")} ariaLabel={t(`${prefix}思考强度`, `${prefix}thinking effort`)}
        placeholder={t("未选择", "Not selected")} layout={layout} choice={layout !== "form"} variant="secondary"
        value={group && model && efforts.some((i) => i.value === thinkingLevel) ? thinkingLevel : null}
        options={efforts} isDisabled={isDisabled || !group || !model || efforts.length <= 1}
        onChange={(next) => { if (next !== thinkingLevel) onThinkingChange(next); }}
      />
    </>
  );
}
