import { useI18n } from "../../kulo-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Label, Popover, Separator, Spinner, Switch, Tooltip } from "@heroui/react";
import type { KuloSettingsView, MainBrainConfig } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { useProviderCatalog } from "../settings/use-provider-catalog";
import { buildProviderModelGroups, effortLabel } from "../settings/settings-helpers";
import {
  buildMainModelChangePatch,
  buildMainProviderChangePatch,
  buildMainThinkingChangePatch,
  resolveActiveMainModelSelection,
  withMainBrainProviderGroup,
} from "../settings/main-brain-provider-options";

type ModelBlockPatch = Omit<Partial<KuloSettingsView["blocks"]["model"]["value"]>, "mainBrain"> & {
  mainBrain?: MainBrainConfig | null;
};

export function ConversationModelSettings({ settings, onSettingsUpdated, showProcess, onShowProcessChange }: {
  settings: KuloSettingsView | null;
  onSettingsUpdated: (settings: KuloSettingsView) => void;
  showProcess: boolean;
  onShowProcessChange: (show: boolean) => void;
}) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const { providers, loading, error: catalogError, refresh } = useProviderCatalog(settings);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    // Restore the scope after disabling a field without reopening the model's focus-triggered menu.
    if (!saving && open && document.activeElement === document.body) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [saving, open]);
  const loadError = catalogError ? catalogError instanceof Error ? catalogError.message : t("加载模型连接失败", "Failed to load model connections") : undefined;
  const block = settings?.blocks.model;
  const groups = useMemo(
    () => block ? withMainBrainProviderGroup(buildProviderModelGroups(block.value, providers), settings?.externalClients, block.value.mainBrain) : [],
    [block, providers, settings?.externalClients, language],
  );
  const active = block
    ? resolveActiveMainModelSelection(block.value)
    : { providerId: "", modelId: "", thinkingLevel: "medium" as const, isMainBrain: false };
  const activeModel = groups
    .find((group) => group.providerId === active.providerId)
    ?.models.find((model) => model.id === active.modelId);
  const activeModelName = activeModel?.name?.trim() || active.modelId.trim();
  const activeEffortText = activeModelName ? effortLabel(active.thinkingLevel, activeModel) : "";
  const activeSummary = activeModelName
    ? activeEffortText
      ? `${activeModelName} · ${activeEffortText}`
      : activeModelName
    : "";
  const baseLabel = t("模型选择", "Model selection");
  const triggerAriaLabel = activeSummary ? `${baseLabel} · ${activeSummary}` : baseLabel;
  const tooltipLabel = activeSummary || baseLabel;

  const save = async (patch: ModelBlockPatch) => {
    if (!block || saving) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      const payload: ModelBlockPatch = { ...block.value, ...patch };
      const result = await kuloRest.saveSettingsBlock("model", block.revision, payload);
      onSettingsUpdated(result.settings);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t("切换模型设置失败", "Failed to change model settings"));
    } finally { setSaving(false); }
  };

  return <Popover isOpen={open} onOpenChange={setOpen}>
    <Tooltip delay={350} isDisabled={open}>
      <Button isIconOnly variant="ghost" aria-label={triggerAriaLabel}>
        <KuloIcon name="token" size={18} />
      </Button>
      <Tooltip.Content placement="top">{tooltipLabel}</Tooltip.Content>
    </Tooltip>
    <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
      <Popover.Dialog ref={dialogRef} className="kulo-compact-fields outline-none">
        <div className="flex items-center justify-between gap-2">
          <Popover.Heading className="text-sm font-semibold text-foreground">{t("模型选择", "Model selection")}</Popover.Heading>
          {saving && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
        </div>
        <ModelSelectionFields
          layout="compact"
          groups={groups} providerId={active.providerId} modelId={active.modelId}
          thinkingLevel={active.thinkingLevel}
          isDisabled={!block || saving} isLoading={loading}
          onProviderChange={(next) => {
            if (!block) return;
            const patch = buildMainProviderChangePatch(block.value, next, groups, settings?.externalClients);
            if (!patch) {
              setSaveError(t("Antigravity 客户端尚未同步可用模型，请先在智能体页面刷新验证。", "No models discovered on the Antigravity client yet. Refresh it in Agents first."));
              return;
            }
            void save(patch as ModelBlockPatch);
          }}
          onModelChange={(id) => {
            if (!block) return;
            const patch = buildMainModelChangePatch(block.value, id, groups);
            if (patch) void save(patch as ModelBlockPatch);
          }}
          onThinkingChange={(thinkingLevel) => {
            if (!block) return;
            void save(buildMainThinkingChangePatch(block.value, thinkingLevel) as ModelBlockPatch);
          }}
        />
        {(saveError || loadError) && <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content><Alert.Description>{saveError || loadError}</Alert.Description></Alert.Content>
          {!saveError && <Button size="sm" variant="ghost" onPress={() => void refresh()}>{t("重试", "Retry")}</Button>}
        </Alert>}
        <Separator />
        <Switch className="w-full" isSelected={showProcess} onChange={onShowProcessChange}>
          <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
            <Label className="text-sm text-foreground">{t("显示执行过程", "Show execution process")}</Label>
            <Switch.Control><Switch.Thumb /></Switch.Control>
          </Switch.Content>
        </Switch>
      </Popover.Dialog>
    </Popover.Content>
  </Popover>;
}
