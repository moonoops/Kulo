import { Button, ComboBox, Input, Label, ListBox, Popover, Select } from "@heroui/react";
import type { ProviderModelItem, ThinkingEffort } from "@kulo/protocol";
import { SelectField } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { modelEffortOptions, type ProviderModelGroup } from "./settings-helpers";

const UNSELECTED = "__unselected__";

export function HelpTip({ label, text, inSwitch = false }: { label: string; text: string; inSwitch?: boolean }) {
  return (
    <Popover>
      <Button type="button" slot={inSwitch ? null : undefined} isIconOnly size="sm" variant="ghost" aria-label={label}>
        <KuloIcon name="help" size={14} />
      </Button>
      <Popover.Content placement="top" className="max-w-[min(320px,calc(100vw-24px))] motion-reduce:animate-none">
        <Popover.Dialog aria-label={label} className="text-sm outline-none">{text}</Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function ModelComboBox({
  providerKey, ariaLabel, triggerLabel, models, selectedId, activeId, placeholder,
  layout = "settings", isDisabled = false, onSelect,
}: {
  providerKey: string; ariaLabel: string; triggerLabel: string; models: readonly ProviderModelItem[];
  selectedId: string | null; activeId: string; placeholder: string;
  layout?: "settings" | "form" | "compact"; isDisabled?: boolean; onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const fieldClass = layout === "settings" ? "kulo-settings-row" : layout === "compact" ? "kulo-compact-row" : "kulo-form-field";
  return (
    <ComboBox
      key={providerKey} aria-label={ariaLabel} selectedKey={selectedId} variant="secondary" fullWidth
      menuTrigger="focus" className={fieldClass} isDisabled={isDisabled}
      onSelectionChange={(k) => { if (k !== null && models.some((m) => m.id === String(k))) onSelect(String(k)); }}
    >
      <Label className="text-sm font-normal text-foreground">{t("模型", "Model")}</Label>
      <ComboBox.InputGroup>
        <Input title={activeId || undefined} placeholder={placeholder} />
        <ComboBox.Trigger aria-label={triggerLabel} />
      </ComboBox.InputGroup>
      <ComboBox.Popover className="motion-reduce:animate-none">
        <ListBox renderEmptyState={() => <span className="p-3 text-sm text-muted">{t("无匹配模型", "No matching models")}</span>}>
          {models.map((item) => (
            <ListBox.Item key={item.id} id={item.id} textValue={item.id}>
              <span className="min-w-0 whitespace-normal break-all">{item.id}</span>
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}

export function ModelSelectionFields({
  groups, providerId, modelId, thinkingLevel, onProviderChange, onModelChange, onThinkingChange,
  isDisabled = false, isLoading = false, defaults = false, layout = "form",
}: {
  groups: ProviderModelGroup[]; providerId: string; modelId: string; thinkingLevel: ThinkingEffort;
  onProviderChange: (provider: string) => void; onModelChange: (model: string) => void;
  onThinkingChange: (effort: ThinkingEffort) => void;
  isDisabled?: boolean; isLoading?: boolean; defaults?: boolean; layout?: "settings" | "form" | "compact";
}) {
  const { t } = useI18n();
  const group = groups.find((item) => item.providerId === providerId);
  const models = group?.models ?? [];
  const model = models.find((item) => item.id === modelId);
  const efforts = modelEffortOptions(model);
  const prefix = defaults ? t("默认", "Default ") : "";
  const unavailable = providerId === "kulo-gateway" ? t("兼容网关", "Compatible gateway") : providerId;
  const fieldClass = layout === "settings" ? "kulo-settings-row" : layout === "compact" ? "kulo-compact-row" : "kulo-form-field";
  const modelPlaceholder = modelId && !model
    ? t(`${modelId}（未添加）`, `${modelId} (not added)`)
    : group && !models.length ? t("暂无已添加模型", "No models added") : t("未选择", "Not selected");

  return (
    <>
      <Select
        aria-label={t(`${prefix}供应商`, `${prefix}provider`)} variant="secondary" fullWidth className={fieldClass}
        placeholder={isLoading ? t("加载中…", "Loading…") : t("未选择", "Not selected")}
        value={group ? providerId : null} isDisabled={isDisabled || isLoading}
        onChange={(key) => {
          const next = key === UNSELECTED || key === null ? "" : String(key);
          if (next !== providerId) onProviderChange(next);
        }}
      >
        <Label className="text-sm font-normal text-foreground">{t("供应商", "Provider")}</Label>
        <Select.Trigger>
          <Select.Value className="truncate">{!group && providerId ? unavailable : undefined}</Select.Value>
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover className="motion-reduce:animate-none">
          <ListBox>
            <ListBox.Item id={UNSELECTED} textValue={t("未选择", "Not selected")}>
              {t("未选择", "Not selected")}<ListBox.ItemIndicator />
            </ListBox.Item>
            {groups.map((item) => (
              <ListBox.Item key={item.providerId} id={item.providerId} textValue={item.label}>
                {item.label}<ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
      <ModelComboBox
        providerKey={providerId} ariaLabel={t(`${prefix}模型`, `${prefix}model`)}
        triggerLabel={t(`展开${prefix}模型列表`, `Open ${prefix}model list`)}
        models={models} selectedId={model?.id ?? null} activeId={modelId}
        placeholder={modelPlaceholder} layout={layout} isDisabled={isDisabled || !group || !models.length}
        onSelect={(id) => { if (id !== modelId) onModelChange(id); }}
      />
      <SelectField
        label={t("思考强度", "Thinking effort")} ariaLabel={t(`${prefix}思考强度`, `${prefix}thinking effort`)}
        placeholder={t("未选择", "Not selected")} layout={layout} choice={layout !== "form"} variant="secondary"
        value={group && model && efforts.some((item) => item.value === thinkingLevel) ? thinkingLevel : null}
        options={efforts} isDisabled={isDisabled || !group || !model || efforts.length <= 1}
        onChange={(next) => { if (next !== thinkingLevel) onThinkingChange(next); }}
      />
    </>
  );
}
